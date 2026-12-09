"""Market data fetcher and timeframe aggregator for TW and US equities."""

from __future__ import annotations

import logging
import os
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

import httpx
import pandas as pd
import yfinance as yf

from backend import db

logger = logging.getLogger("vpa_observer.fetcher")

RAW_INTERVALS = ("1d", "60m", "15m", "5m")
SUPPORTED_INTERVALS = ("5m", "15m", "60m", "1d", "1w", "1mo")

PERIOD_CONFIG = {
    "1d": {"full": "5y", "inc": "1mo"},
    "60m": {"full": "730d", "inc": "30d"},
    "15m": {"full": "60d", "inc": "14d"},
    "5m": {"full": "60d", "inc": "7d"},
}

TW_CODE_RE = re.compile(r"^\d{4,6}[A-Z]?$")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
LATIN_RE = re.compile(r"[A-Za-z]")
INDEX_VOLUME_PROXY: dict[str, str] = {"^SOX": "SOXX"}
TWII_SYMBOL = "^TWII"
TWII_INTRADAY_PROXY = "0050.TW"
TWII_INTRADAY_INTERVALS = ("60m", "15m", "5m")
TAIPEI_TZ = ZoneInfo("Asia/Taipei")

_TW_NAME_CACHE: dict[str, str] = {}
_TW_NAME_CACHE_TS: float = 0.0
_TW_NAME_CACHE_TTL = 12 * 3600

_TWSE_COUNT_CACHE: dict[str, float] = {}
_TWSE_COUNT_CACHE_TS: float = 0.0
_TWSE_COUNT_CACHE_TTL = 600
_TWII_REPAIR_TRIED: set[tuple[str, str]] = set()


def has_cjk(text: str) -> bool:
    """Return True if text contains at least one CJK character."""
    return bool(CJK_RE.search(text or ""))


def has_latin(text: str) -> bool:
    """Return True if text contains at least one ASCII Latin letter."""
    return bool(LATIN_RE.search(text or ""))


def infer_market(symbol: str) -> str:
    """Infer market code ('TW' or 'US') from a normalized symbol."""
    upper = symbol.upper()
    if upper.endswith(".TW") or upper.endswith(".TWO") or upper == "^TWII":
        return "TW"
    return "US"


def _probe_yfinance_has_data(symbol: str) -> bool:
    """Check quickly whether a symbol returns recent daily bars on Yahoo Finance."""
    try:
        df = yf.Ticker(symbol).history(period="5d", interval="1d", auto_adjust=False)
        return df is not None and not df.empty
    except Exception:
        return False


def normalize_symbol(raw_symbol: str) -> tuple[str, str]:
    """Normalize user input symbol into (canonical_symbol, market).

    Pure Taiwan stock codes like '2330' or '6488' probe '.TW' then '.TWO'.
    """
    cleaned = raw_symbol.strip().upper()
    if not cleaned:
        raise ValueError("Symbol cannot be empty")

    if cleaned == "^TWII":
        return "^TWII", "TW"

    if cleaned.endswith(".TW") or cleaned.endswith(".TWO"):
        return cleaned, "TW"

    if TW_CODE_RE.match(cleaned):
        tw_candidate = f"{cleaned}.TW"
        if _probe_yfinance_has_data(tw_candidate):
            return tw_candidate, "TW"
        two_candidate = f"{cleaned}.TWO"
        if _probe_yfinance_has_data(two_candidate):
            return two_candidate, "TW"
        return tw_candidate, "TW"

    return cleaned, "US"


def _df_to_bars(df: pd.DataFrame) -> list[dict[str, Any]]:
    """Convert a yfinance OHLCV DataFrame into clean bar dicts."""
    if df is None or df.empty:
        return []

    work = df.copy()
    if isinstance(work.columns, pd.MultiIndex):
        work.columns = work.columns.get_level_values(0)

    required_cols = {"Open", "High", "Low", "Close", "Volume"}
    if not required_cols.issubset(set(work.columns)):
        return []

    work = work.dropna(subset=["Open", "High", "Low", "Close"])
    if work.empty:
        return []

    idx = pd.to_datetime(work.index)
    if idx.tzinfo is None:
        idx = idx.tz_localize(timezone.utc)
    else:
        idx = idx.tz_convert(timezone.utc)

    timestamps = [int(t.timestamp()) for t in idx]
    bars: list[dict[str, Any]] = []
    for ts, (_, row) in zip(timestamps, work.iterrows()):
        o = float(row["Open"])
        h = float(row["High"])
        l = float(row["Low"])
        c = float(row["Close"])
        v = float(row["Volume"]) if pd.notna(row["Volume"]) else 0.0
        if o <= 0 or h <= 0 or l <= 0 or c <= 0:
            continue
        bars.append(
            {
                "ts": int(ts),
                "open": o,
                "high": h,
                "low": l,
                "close": c,
                "volume": max(0.0, v),
            }
        )
    return bars


def _fetch_finmind_daily(symbol: str, days: int = 1825) -> list[dict[str, Any]]:
    """Optional FinMind fallback for Taiwan daily OHLCV when FINMIND_TOKEN is configured."""
    token = os.environ.get("FINMIND_TOKEN", "").strip()
    if not token or not (symbol.endswith(".TW") or symbol.endswith(".TWO")):
        return []

    stock_id = symbol.split(".")[0]
    start_date = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%d")
    params = {
        "dataset": "TaiwanStockPrice",
        "data_id": stock_id,
        "start_date": start_date,
        "token": token,
    }
    try:
        resp = httpx.get(
            "https://api.finmindtrade.com/api/v4/data",
            params=params,
            timeout=20.0,
        )
        resp.raise_for_status()
        payload = resp.json()
        if payload.get("status") != 200:
            return []
        bars: list[dict[str, Any]] = []
        for row in payload.get("data", []):
            dt = datetime.strptime(row["date"], "%Y-%m-%d").replace(tzinfo=timezone.utc)
            o = float(row["open"])
            h = float(row["max"])
            l = float(row["min"])
            c = float(row["close"])
            v = float(row["Trading_Volume"])
            if o <= 0 or h <= 0 or l <= 0 or c <= 0:
                continue
            bars.append(
                {
                    "ts": int(dt.timestamp()),
                    "open": o,
                    "high": h,
                    "low": l,
                    "close": c,
                    "volume": max(0.0, v),
                }
            )
        return bars
    except Exception as exc:
        logger.warning("FinMind fallback failed for %s: %s", symbol, exc)
        return []


def _fetch_twse_daily_counts() -> dict[str, float]:
    """Return {'YYYY-MM-DD': transaction_count} from TWSE after-trading FMTQIK data."""
    global _TWSE_COUNT_CACHE, _TWSE_COUNT_CACHE_TS
    now = time.time()
    if _TWSE_COUNT_CACHE and (now - _TWSE_COUNT_CACHE_TS) < _TWSE_COUNT_CACHE_TTL:
        return _TWSE_COUNT_CACHE

    try:
        resp = httpx.get(
            "https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK",
            params={"response": "json"},
            timeout=10.0,
        )
        resp.raise_for_status()
        payload = resp.json()
        rows = payload.get("data") or []
    except Exception as exc:
        logger.warning("TWSE FMTQIK volume fallback failed: %s", exc)
        return {}

    twse_counts: dict[str, float] = {}
    for row in rows:
        if len(row) < 4:
            continue
        parts = str(row[0]).strip().split("/")
        if len(parts) != 3:
            continue
        try:
            ad_year = int(parts[0]) + 1911
            date_key = f"{ad_year:04d}-{int(parts[1]):02d}-{int(parts[2]):02d}"
            tx_count = float(str(row[3]).replace(",", "").strip())
            if tx_count > 0:
                twse_counts[date_key] = tx_count
        except ValueError:
            continue

    if twse_counts:
        _TWSE_COUNT_CACHE = twse_counts
        _TWSE_COUNT_CACHE_TS = now
    return twse_counts


def _patch_twii_daily_volume(bars: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Fill missing zero-volume ^TWII daily bars using TWSE after-trading FMTQIK data.

    TWSE transaction counts (row[3]) match Yahoo Finance's historical ^TWII volume scale,
    keeping rolling 20-period volume averages consistent across bars.
    """
    if not bars or not any(b["volume"] <= 0 for b in bars):
        return bars

    twse_counts = _fetch_twse_daily_counts()
    if not twse_counts:
        return bars

    for bar in bars:
        if bar["volume"] <= 0:
            date_key = datetime.fromtimestamp(bar["ts"], tz=TAIPEI_TZ).strftime("%Y-%m-%d")
            if date_key in twse_counts:
                bar["volume"] = twse_counts[date_key]
    return bars


def _twii_daily_volume_totals() -> dict[str, float]:
    """Return {'YYYY-MM-DD': daily volume} for ^TWII, preferring cached daily bars."""
    totals: dict[str, float] = {}
    for bar in db.get_bars(TWII_SYMBOL, "1d", limit=3000):
        if bar["volume"] > 0:
            date_key = datetime.fromtimestamp(bar["ts"], tz=TAIPEI_TZ).strftime("%Y-%m-%d")
            totals[date_key] = float(bar["volume"])

    for date_key, count in _fetch_twse_daily_counts().items():
        totals.setdefault(date_key, count)
    return totals


def _apply_twii_intraday_volume(
    bars: list[dict[str, Any]],
    ts_vol: dict[int, float],
    daily_totals: dict[str, float],
    allow_flat: bool = False,
) -> bool:
    """Assign volumes to zero-volume ^TWII intraday bars; return True if any changed.

    A day with a known daily total distributes that total over its zero-volume bars using
    the proxy's intraday shape. A day without one (today, before TWSE publishes) reuses
    the most recent proxy-to-index scale. `allow_flat` spreads the total evenly when the
    proxy has no data for that day at all.
    """
    day_bars: dict[str, list[dict[str, Any]]] = {}
    for bar in bars:
        date_key = datetime.fromtimestamp(bar["ts"], tz=TAIPEI_TZ).strftime("%Y-%m-%d")
        day_bars.setdefault(date_key, []).append(bar)

    day_weights: dict[str, list[float]] = {}
    scale_ratios: dict[str, float] = {}
    for date_key, group in day_bars.items():
        known = [ts_vol.get(b["ts"], 0.0) for b in group]
        positive = [w for w in known if w > 0]
        if not positive:
            continue

        avg = sum(positive) / len(positive)
        weights = [w if w > 0 else avg for w in known]
        day_weights[date_key] = weights
        day_total = daily_totals.get(date_key)
        if day_total and day_total > 0:
            scale_ratios[date_key] = day_total / sum(weights)

    ratio_days = sorted(scale_ratios)
    changed = False

    for date_key, group in day_bars.items():
        if all(b["volume"] > 0 for b in group):
            continue

        weights = day_weights.get(date_key)
        if weights is None:
            if not allow_flat:
                continue
            weights = [1.0] * len(group)

        weight_sum = sum(weights)
        if weight_sum <= 0:
            continue

        day_total = daily_totals.get(date_key)
        if day_total and day_total > 0:
            existing = sum(b["volume"] for b in group if b["volume"] > 0)
            remaining = day_total - existing
            if remaining <= 0:
                continue
            for bar, weight in zip(group, weights):
                if bar["volume"] <= 0:
                    bar["volume"] = remaining * weight / weight_sum
                    changed = True
            continue

        ratio = scale_ratios.get(date_key)
        if ratio is None:
            earlier = [d for d in ratio_days if d < date_key]
            if earlier:
                ratio = scale_ratios[earlier[-1]]
            elif ratio_days:
                ratio = scale_ratios[ratio_days[0]]
            else:
                continue
        for bar, weight in zip(group, weights):
            if bar["volume"] <= 0:
                bar["volume"] = weight * ratio
                changed = True

    return changed


def _fetch_proxy_volume_map(
    proxy_symbol: str, period: str, interval: str
) -> dict[int, float]:
    """Return {ts: volume} for a proxy symbol, or an empty map when unavailable."""
    try:
        proxy_df = yf.Ticker(proxy_symbol).history(
            period=period, interval=interval, auto_adjust=False
        )
        proxy_bars = _df_to_bars(proxy_df)
    except Exception as exc:
        logger.warning(
            "Proxy volume fetch failed (%s %s %s): %s",
            proxy_symbol,
            interval,
            period,
            exc,
        )
        return {}
    return {b["ts"]: b["volume"] for b in proxy_bars if b["volume"] > 0}


def _patch_twii_intraday_volume(
    bars: list[dict[str, Any]],
    proxy_symbol: str,
    period: str,
    interval: str,
) -> list[dict[str, Any]]:
    """Fill zero-volume ^TWII intraday bars using a proxy ETF's intraday volume shape.

    Yahoo Finance reports zero volume for ^TWII on every intraday timeframe, so each bar
    takes the proxy ETF's volume for the same timestamp, rescaled so a finished trading
    day's bars sum to the ^TWII daily total (TWSE transaction count) already in use.
    """
    if not bars or not any(b["volume"] <= 0 for b in bars):
        return bars

    ts_vol = _fetch_proxy_volume_map(proxy_symbol, period, interval)
    if not ts_vol:
        return bars

    _apply_twii_intraday_volume(bars, ts_vol, _twii_daily_volume_totals())
    return bars


def _repair_twii_intraday_volume(symbol: str, interval: str) -> bool:
    """Backfill zero-volume ^TWII intraday bars already stored in SQLite.

    Bars older than Yahoo's intraday window cannot be re-fetched, so stored zeros are
    filled from the daily total (proxy shape when still available, otherwise even split).
    Returns True when the database was updated.
    """
    if symbol != TWII_SYMBOL or interval not in TWII_INTRADAY_INTERVALS:
        return False

    key = (symbol, interval)
    if key in _TWII_REPAIR_TRIED:
        return False

    stored = db.get_bars(symbol, interval, limit=8000)
    if not stored or not any(b["volume"] <= 0 for b in stored):
        return False

    _TWII_REPAIR_TRIED.add(key)

    ts_vol = _fetch_proxy_volume_map(
        TWII_INTRADAY_PROXY, PERIOD_CONFIG[interval]["full"], interval
    )
    if not _apply_twii_intraday_volume(
        stored, ts_vol, _twii_daily_volume_totals(), allow_flat=True
    ):
        return False

    db.upsert_bars(symbol, interval, stored)
    return True


def _patch_index_proxy_volume(
    bars: list[dict[str, Any]],
    proxy_symbol: str,
    period: str,
    interval: str,
) -> list[dict[str, Any]]:
    """Fill zero-volume index bars using a liquid proxy ETF's volume for the same timeframe."""
    if not bars or not any(b["volume"] <= 0 for b in bars):
        return bars

    try:
        proxy_df = yf.Ticker(proxy_symbol).history(
            period=period, interval=interval, auto_adjust=False
        )
        proxy_bars = _df_to_bars(proxy_df)
    except Exception as exc:
        logger.warning(
            "Proxy volume fetch failed (%s -> %s %s): %s",
            proxy_symbol,
            interval,
            period,
            exc,
        )
        return bars

    if not proxy_bars:
        return bars

    ts_vol = {b["ts"]: b["volume"] for b in proxy_bars if b["volume"] > 0}
    date_vol: dict[str, float] = {}
    tz_ny = ZoneInfo("America/New_York")
    if interval == "1d":
        for b in proxy_bars:
            if b["volume"] > 0:
                date_key = datetime.fromtimestamp(b["ts"], tz=tz_ny).strftime("%Y-%m-%d")
                date_vol[date_key] = b["volume"]

    for bar in bars:
        if bar["volume"] <= 0:
            if bar["ts"] in ts_vol:
                bar["volume"] = ts_vol[bar["ts"]]
            elif date_vol:
                date_key = datetime.fromtimestamp(bar["ts"], tz=tz_ny).strftime("%Y-%m-%d")
                if date_key in date_vol:
                    bar["volume"] = date_vol[date_key]
    return bars


def _load_tw_official_names() -> dict[str, str]:
    """Fetch and cache official Taiwan stock/ETF Chinese names from TWSE and TPEx OpenAPI."""
    global _TW_NAME_CACHE, _TW_NAME_CACHE_TS
    now = time.time()
    if _TW_NAME_CACHE and (now - _TW_NAME_CACHE_TS) < _TW_NAME_CACHE_TTL:
        return _TW_NAME_CACHE

    mapping: dict[str, str] = {"^TWII": "加權指數"}
    sources = (
        ("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL", "Code", "Name"),
        ("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes", "SecuritiesCompanyCode", "CompanyName"),
    )
    for url, code_key, name_key in sources:
        try:
            resp = httpx.get(url, timeout=10.0)
            resp.raise_for_status()
            rows = resp.json()
            if isinstance(rows, list):
                for row in rows:
                    code = str(row.get(code_key, "")).strip().upper()
                    zh = str(row.get(name_key, "")).strip()
                    if code and zh:
                        mapping[code] = zh
        except Exception as exc:
            logger.warning("Failed to fetch TW official names from %s: %s", url, exc)

    if len(mapping) > 1:
        _TW_NAME_CACHE = mapping
        _TW_NAME_CACHE_TS = now
    elif not _TW_NAME_CACHE:
        _TW_NAME_CACHE = mapping
    return _TW_NAME_CACHE


def _get_tw_official_zh_name(symbol: str) -> str:
    """Lookup official Chinese short name for a TW symbol (e.g. '2330.TW', '3374.TWO', '^TWII')."""
    upper = symbol.upper()
    mapping = _load_tw_official_names()
    if upper in mapping:
        return mapping[upper]
    code = upper.split(".")[0]
    return mapping.get(code, "")


def resolve_display_name(symbol: str, ticker: yf.Ticker | None = None) -> str:
    """Resolve human-readable display name; TW stocks combine official Chinese + English names."""
    t = ticker or yf.Ticker(symbol)
    en_name = ""
    try:
        info = t.info or {}
        raw = info.get("shortName") or info.get("longName") or ""
        en_name = " ".join(str(raw).split())
    except Exception:
        en_name = ""

    if infer_market(symbol) == "TW":
        zh_name = _get_tw_official_zh_name(symbol)
        if zh_name and en_name:
            if zh_name in en_name:
                return en_name[:80]
            if en_name in zh_name:
                return zh_name[:80]
            return f"{zh_name} {en_name}"[:80]
        if zh_name:
            return zh_name[:80]

    return (en_name or symbol)[:80]


def _uses_volume_patch(symbol: str, interval: str) -> bool:
    """Whether zero-volume bars for this symbol/interval are backfilled from another source."""
    if symbol in INDEX_VOLUME_PROXY:
        return True
    return symbol == TWII_SYMBOL and (
        interval == "1d" or interval in TWII_INTRADAY_INTERVALS
    )


def fetch_and_store(
    symbol: str,
    intervals: tuple[str, ...] | list[str] | None = None,
    full: bool = False,
) -> dict[str, Any]:
    """Download OHLCV data for given intervals and persist into SQLite."""
    target_intervals = list(intervals) if intervals else list(RAW_INTERVALS)
    ticker = yf.Ticker(symbol)
    written: dict[str, int] = {}
    errors: dict[str, str] = {}

    for interval in target_intervals:
        if interval not in PERIOD_CONFIG:
            continue
        has_existing = db.has_bars(symbol, interval)
        mode = "full" if (full or not has_existing) else "inc"
        if mode == "inc" and _uses_volume_patch(symbol, interval):
            recent_bars = db.get_bars(symbol, interval, limit=50)
            if recent_bars and all(b["volume"] <= 0 for b in recent_bars):
                mode = "full"
        period = PERIOD_CONFIG[interval][mode]
        bars: list[dict[str, Any]] = []

        try:
            df = ticker.history(period=period, interval=interval, auto_adjust=False)
            bars = _df_to_bars(df)
        except Exception as exc:
            errors[interval] = str(exc)
            logger.warning("yfinance fetch error (%s %s): %s", symbol, interval, exc)

        if not bars and interval == "1d" and infer_market(symbol) == "TW":
            bars = _fetch_finmind_daily(symbol)

        if bars and symbol == TWII_SYMBOL and interval == "1d":
            bars = _patch_twii_daily_volume(bars)

        if bars and symbol == TWII_SYMBOL and interval in TWII_INTRADAY_INTERVALS:
            bars = _patch_twii_intraday_volume(
                bars, TWII_INTRADAY_PROXY, period, interval
            )

        if bars and symbol in INDEX_VOLUME_PROXY:
            bars = _patch_index_proxy_volume(
                bars, INDEX_VOLUME_PROXY[symbol], period, interval
            )

        if bars:
            written[interval] = db.upsert_bars(symbol, interval, bars)
        else:
            written[interval] = 0

    existing_item = db.get_watchlist_item(symbol)
    if existing_item:
        cur_name = existing_item.get("name") or ""
        needs_name = not cur_name or cur_name == symbol
        if infer_market(symbol) == "TW" and not (has_cjk(cur_name) and has_latin(cur_name)):
            needs_name = True
        name = resolve_display_name(symbol, ticker) if needs_name else None
        db.update_watchlist_sync_time(symbol, name=name)

    return {
        "symbol": symbol,
        "written": written,
        "errors": errors,
    }


def _resample_daily_bars(
    daily_bars: list[dict[str, Any]], target_interval: str, market: str
) -> list[dict[str, Any]]:
    """Aggregate daily OHLCV bars into weekly ('1w') or monthly ('1mo') bars."""
    if not daily_bars:
        return []

    df = pd.DataFrame(daily_bars)
    tz_name = "Asia/Taipei" if market == "TW" else "America/New_York"
    dt_index = pd.to_datetime(df["ts"], unit="s", utc=True).dt.tz_convert(tz_name)
    df.index = dt_index

    rule = "W-FRI" if target_interval == "1w" else "ME"
    agg = (
        df.resample(rule)
        .agg(
            {
                "open": "first",
                "high": "max",
                "low": "min",
                "close": "last",
                "volume": "sum",
            }
        )
        .dropna(subset=["open", "high", "low", "close"])
    )

    result: list[dict[str, Any]] = []
    for idx_ts, row in agg.iterrows():
        utc_date = idx_ts.tz_convert(timezone.utc)
        result.append(
            {
                "ts": int(utc_date.timestamp()),
                "open": float(row["open"]),
                "high": float(row["high"]),
                "low": float(row["low"]),
                "close": float(row["close"]),
                "volume": float(row["volume"]),
            }
        )
    return result


def get_bars_for_chart(symbol: str, interval: str, limit: int = 1500) -> list[dict[str, Any]]:
    """Return bars for any supported timeframe, auto-fetching if DB cache is empty."""
    if interval not in SUPPORTED_INTERVALS:
        raise ValueError(f"Unsupported interval: {interval}")

    market = infer_market(symbol)
    if interval in ("1w", "1mo"):
        daily_bars = db.get_bars(symbol, "1d", limit=3000)
        needs_proxy_upgrade = (
            _uses_volume_patch(symbol, "1d")
            and daily_bars
            and all(b["volume"] <= 0 for b in daily_bars)
        )
        if not daily_bars or needs_proxy_upgrade:
            fetch_and_store(symbol, intervals=["1d"], full=True)
            daily_bars = db.get_bars(symbol, "1d", limit=3000)
        resampled = _resample_daily_bars(daily_bars, interval, market)
        return resampled[-limit:]

    bars = db.get_bars(symbol, interval, limit=limit)
    needs_proxy_upgrade = (
        _uses_volume_patch(symbol, interval)
        and bars
        and all(b["volume"] <= 0 for b in bars)
    )
    if not bars or needs_proxy_upgrade:
        fetch_and_store(symbol, intervals=[interval], full=True)
        bars = db.get_bars(symbol, interval, limit=limit)
    if _repair_twii_intraday_volume(symbol, interval):
        bars = db.get_bars(symbol, interval, limit=limit)
    return bars
