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

# Daily bars kept for weekly/monthly resampling; sized so a max-length US
# index history on Yahoo (^GSPC reaches back to 1928, ~25k trading days) is
# not truncated to the most recent ~12 years by the old 3000-bar cap.
DAILY_RESAMPLE_LIMIT = 100_000


def _full_period_for(symbol: str, interval: str) -> str:
    """Return the full-sync Yahoo period for a symbol/interval.

    US indices (symbols starting with '^' other than ^TWII) have far more
    daily history than the default 5y window — ^SOX reaches 1994 and ^GSPC
    1928 on Yahoo — so they fetch 'max'. ^TWII stays on the default window
    because its daily amount backfill queries TWSE month by month, and a
    max window would mean hundreds of requests on every full sync.
    """
    upper = symbol.upper()
    if interval == "1d" and upper.startswith("^") and upper != TWII_SYMBOL:
        return "max"
    return PERIOD_CONFIG[interval]["full"]

_TW_UNIVERSE_CACHE: list[dict[str, str]] = []
_TW_UNIVERSE_CACHE_TS: float = 0.0
_TW_UNIVERSE_CACHE_TTL = 12 * 3600

_SEARCH_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_SEARCH_CACHE_TTL = 300.0

_TWSE_COUNT_CACHE: dict[str, float] = {}
_TWSE_COUNT_CACHE_TS: float = 0.0
_TWSE_COUNT_CACHE_TTL = 600
_TWSE_AMOUNT_CACHE: dict[str, tuple[float, dict[str, float]]] = {}
_TWSE_AMOUNT_CACHE_TTL = 3600
_TWSE_HEADERS = {
    "User-Agent": "Mozilla/5.0",
    "Referer": "https://www.twse.com.tw/zh/trading/historical/fmtqik.html",
}
_TWII_REPAIR_TRIED: set[tuple[str, str]] = set()
_TWII_AMOUNT_REPAIR_TRIED: set[tuple[str, str]] = set()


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
                # Yahoo chart API has no turnover field; estimate as
                # volume x close. ^TWII amounts are overwritten with the
                # official TWSE market total before storing.
                "amount": max(0.0, v) * c if v > 0 else 0.0,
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
            money = row.get("Trading_money")
            amount = float(money) if money not in (None, "") else max(0.0, v) * c
            bars.append(
                {
                    "ts": int(dt.timestamp()),
                    "open": o,
                    "high": h,
                    "low": l,
                    "close": c,
                    "volume": max(0.0, v),
                    "amount": max(0.0, amount),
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


def _fetch_twse_month_amounts(month: str) -> dict[str, float]:
    """Return {'YYYY-MM-DD': total market turnover (NT$)} for one YYYYMM month.

    Source is TWSE FMTQIK (row[2] is the all-securities traded value). One
    request covers a whole month, unlike the per-day category breakdowns.
    """
    now = time.time()
    cached = _TWSE_AMOUNT_CACHE.get(month)
    if cached and (now - cached[0]) < _TWSE_AMOUNT_CACHE_TTL:
        return cached[1]

    amounts: dict[str, float] = {}
    try:
        resp = httpx.get(
            "https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK",
            params={"date": f"{month}01", "response": "json"},
            headers=_TWSE_HEADERS,
            timeout=15.0,
        )
        resp.raise_for_status()
        rows = resp.json().get("data") or []
    except Exception as exc:
        logger.warning("TWSE FMTQIK amount fetch failed (%s): %s", month, exc)
        return {}

    for row in rows:
        if len(row) < 3:
            continue
        parts = str(row[0]).strip().split("/")
        if len(parts) != 3:
            continue
        try:
            ad_year = int(parts[0]) + 1911
            date_key = f"{ad_year:04d}-{int(parts[1]):02d}-{int(parts[2]):02d}"
            amount = float(str(row[2]).replace(",", "").strip())
            if amount > 0:
                amounts[date_key] = amount
        except ValueError:
            continue

    if amounts:
        _TWSE_AMOUNT_CACHE[month] = (now, amounts)
    return amounts


def _fetch_twse_daily_amounts(months: set[str]) -> dict[str, float]:
    """Merge TWSE monthly total turnover for every YYYYMM in ``months``."""
    merged: dict[str, float] = {}
    for month in sorted(months):
        merged.update(_fetch_twse_month_amounts(month))
    return merged


def _twii_bar_months(bars: list[dict[str, Any]]) -> set[str]:
    return {
        datetime.fromtimestamp(b["ts"], tz=TAIPEI_TZ).strftime("%Y%m") for b in bars
    }


def _patch_twii_daily_amount(bars: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Overwrite ^TWII daily amount with the official TWSE market turnover.

    Yahoo's volume x index-points estimate is meaningless for an index, so
    dates without an official total get amount 0 (frontend then falls back
    to the volume metric instead of mixing scales).
    """
    if not bars:
        return bars
    amounts = _fetch_twse_daily_amounts(_twii_bar_months(bars))
    for bar in bars:
        date_key = datetime.fromtimestamp(bar["ts"], tz=TAIPEI_TZ).strftime("%Y-%m-%d")
        bar["amount"] = float(amounts.get(date_key, 0.0))
    return bars


def _twii_daily_amount_totals(
    months: set[str] | None = None,
) -> dict[str, float]:
    """Return {'YYYY-MM-DD': turnover} for ^TWII from stored bars plus TWSE."""
    totals: dict[str, float] = {}
    for bar in db.get_bars(TWII_SYMBOL, "1d", limit=3000):
        amount = float(bar.get("amount") or 0.0)
        if amount > 0:
            date_key = datetime.fromtimestamp(bar["ts"], tz=TAIPEI_TZ).strftime(
                "%Y-%m-%d"
            )
            totals[date_key] = amount
    if months:
        for date_key, amount in _fetch_twse_daily_amounts(months).items():
            totals.setdefault(date_key, amount)
    return totals


def _twii_amount_per_volume_ratio() -> float | None:
    """Mean NT$ per stored volume unit over the last 5 stored daily bars."""
    ratios: list[float] = []
    for bar in db.get_bars(TWII_SYMBOL, "1d", limit=20):
        volume = float(bar.get("volume") or 0.0)
        amount = float(bar.get("amount") or 0.0)
        if volume > 0 and amount > 0:
            ratios.append(amount / volume)
        if len(ratios) >= 5:
            break
    if not ratios:
        return None
    return sum(ratios) / len(ratios)


def _apply_twii_intraday_amount(
    bars: list[dict[str, Any]],
    daily_amounts: dict[str, float],
) -> bool:
    """Fill zero ^TWII intraday amounts from official daily totals.

    A day with a known total allocates it in proportion to bar volumes
    (already proxy-shaped by the volume patch); a day without one (today,
    before TWSE publishes) reuses the most recent stored NT$-per-volume
    ratio. Returns True if any bar changed.
    """
    if not bars:
        return False

    day_bars: dict[str, list[dict[str, Any]]] = {}
    for bar in bars:
        date_key = datetime.fromtimestamp(bar["ts"], tz=TAIPEI_TZ).strftime("%Y-%m-%d")
        day_bars.setdefault(date_key, []).append(bar)

    ratio_by_day: dict[str, float] = {}
    for date_key, group in day_bars.items():
        total = daily_amounts.get(date_key, 0.0)
        volume_sum = sum(float(b.get("volume") or 0.0) for b in group)
        if total > 0 and volume_sum > 0:
            ratio_by_day[date_key] = total / volume_sum
    fallback_ratio = _twii_amount_per_volume_ratio()

    changed = False
    for date_key, group in day_bars.items():
        if all(float(b.get("amount") or 0.0) > 0 for b in group):
            continue
        total = daily_amounts.get(date_key, 0.0)
        volume_sum = sum(float(b.get("volume") or 0.0) for b in group)
        if total > 0:
            for bar in group:
                if float(bar.get("amount") or 0.0) > 0:
                    continue
                volume = float(bar.get("volume") or 0.0)
                if volume_sum > 0 and volume > 0:
                    bar["amount"] = total * volume / volume_sum
                else:
                    bar["amount"] = total / len(group)
                changed = True
            continue

        ratio = ratio_by_day.get(date_key)
        if ratio is None:
            earlier = [d for d in sorted(ratio_by_day) if d < date_key]
            if earlier:
                ratio = ratio_by_day[earlier[-1]]
            elif ratio_by_day:
                ratio = ratio_by_day[sorted(ratio_by_day)[0]]
            else:
                ratio = fallback_ratio
        if ratio is None or ratio <= 0:
            continue
        for bar in group:
            if float(bar.get("amount") or 0.0) > 0:
                continue
            bar["amount"] = float(bar.get("volume") or 0.0) * ratio
            if bar["amount"] > 0:
                changed = True
    return changed


def _repair_twii_daily_amount() -> bool:
    """Backfill zero ^TWII daily amounts already stored in SQLite from TWSE.

    Returns True when the database was updated. Attempted at most once per
    process (same guard as the intraday volume repair).
    """
    key = (TWII_SYMBOL, "1d-amount")
    if key in _TWII_AMOUNT_REPAIR_TRIED:
        return False
    stored = db.get_bars(TWII_SYMBOL, "1d", limit=3000)
    if not stored or all(float(b.get("amount") or 0.0) > 0 for b in stored):
        return False
    _TWII_AMOUNT_REPAIR_TRIED.add(key)

    amounts = _fetch_twse_daily_amounts(_twii_bar_months(stored))
    changed = False
    for bar in stored:
        if float(bar.get("amount") or 0.0) > 0:
            continue
        date_key = datetime.fromtimestamp(bar["ts"], tz=TAIPEI_TZ).strftime("%Y-%m-%d")
        official = amounts.get(date_key, 0.0)
        if official > 0:
            bar["amount"] = float(official)
            changed = True
    if not changed:
        return False
    db.upsert_bars(TWII_SYMBOL, "1d", stored)
    return True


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
    Amounts are then allocated from the official TWSE daily turnover in the
    same proportions.
    """
    if not bars:
        return bars

    if any(b["volume"] <= 0 for b in bars):
        ts_vol = _fetch_proxy_volume_map(proxy_symbol, period, interval)
        if ts_vol:
            _apply_twii_intraday_volume(bars, ts_vol, _twii_daily_volume_totals())

    if any(float(b.get("amount") or 0.0) <= 0 for b in bars):
        _apply_twii_intraday_amount(
            bars, _twii_daily_amount_totals(_twii_bar_months(bars))
        )
    return bars


def _repair_twii_intraday_volume(symbol: str, interval: str) -> bool:
    """Backfill zero-volume / zero-amount ^TWII intraday bars already stored in SQLite.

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
    needs_volume = any(b["volume"] <= 0 for b in stored) if stored else False
    needs_amount = (
        any(float(b.get("amount") or 0.0) <= 0 for b in stored) if stored else False
    )
    if not stored or not (needs_volume or needs_amount):
        return False

    _TWII_REPAIR_TRIED.add(key)

    changed = False
    if needs_volume:
        ts_vol = _fetch_proxy_volume_map(
            TWII_INTRADAY_PROXY, PERIOD_CONFIG[interval]["full"], interval
        )
        changed = _apply_twii_intraday_volume(
            stored, ts_vol, _twii_daily_volume_totals(), allow_flat=True
        )
    if needs_amount:
        changed = (
            _apply_twii_intraday_amount(
                stored, _twii_daily_amount_totals(_twii_bar_months(stored))
            )
            or changed
        )
    if not changed:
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
            if bar["volume"] > 0:
                bar["amount"] = bar["volume"] * float(bar["close"])
    return bars


def _load_tw_universe() -> list[dict[str, str]]:
    """Fetch and cache all TWSE/TPEx listed symbols with official Chinese names."""
    global _TW_UNIVERSE_CACHE, _TW_UNIVERSE_CACHE_TS
    now = time.time()
    if (
        _TW_UNIVERSE_CACHE
        and (now - _TW_UNIVERSE_CACHE_TS) < _TW_UNIVERSE_CACHE_TTL
    ):
        return _TW_UNIVERSE_CACHE

    entries: list[dict[str, str]] = [
        {"code": "^TWII", "symbol": "^TWII", "name": "加權指數", "market": "TW"}
    ]
    sources = (
        (
            "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL",
            "Code",
            "Name",
            ".TW",
        ),
        (
            "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes",
            "SecuritiesCompanyCode",
            "CompanyName",
            ".TWO",
        ),
    )
    for url, code_key, name_key, suffix in sources:
        try:
            resp = httpx.get(url, timeout=10.0)
            resp.raise_for_status()
            rows = resp.json()
            if isinstance(rows, list):
                for row in rows:
                    code = str(row.get(code_key, "")).strip().upper()
                    zh = " ".join(str(row.get(name_key, "")).split())
                    if code and zh:
                        entries.append(
                            {
                                "code": code,
                                "symbol": f"{code}{suffix}",
                                "name": zh,
                                "market": "TW",
                            }
                        )
        except Exception as exc:
            logger.warning("Failed to fetch TW universe from %s: %s", url, exc)

    if len(entries) > 1:
        _TW_UNIVERSE_CACHE = entries
        _TW_UNIVERSE_CACHE_TS = now
    elif not _TW_UNIVERSE_CACHE:
        _TW_UNIVERSE_CACHE = entries
    return _TW_UNIVERSE_CACHE


def _load_tw_official_names() -> dict[str, str]:
    """Return {code or symbol: official Chinese name} for TWSE and TPEx."""
    mapping: dict[str, str] = {}
    for entry in _load_tw_universe():
        mapping[entry["code"]] = entry["name"]
        mapping[entry["symbol"]] = entry["name"]
    return mapping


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


_SEARCH_QUOTE_TYPES = {"EQUITY", "ETF", "INDEX", "MUTUALFUND"}
_US_SEARCH_EXCHANGES = {
    "NMS",
    "NGM",
    "NCM",
    "NYQ",
    "NYE",
    "NAS",
    "NYS",
    "PCX",
    "ASE",
    "BTS",
    "PNK",
    "OQX",
    "OQB",
    "OQM",
    "OTC",
    "BATS",
    "TAI",
}
_YAHOO_SEARCH_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
    ),
    "Accept": "application/json,text/plain,*/*",
}
_YAHOO_SEARCH_BLOCKED_UNTIL = 0.0


def _match_rank(query: str, code: str, name: str) -> int | None:
    """Rank how well a query matches a code/name pair; None means no match."""
    q = query.strip().lower()
    if not q:
        return None
    code_l = (code or "").lower()
    name_l = (name or "").lower()
    symbol_base = code_l.split(".")[0]
    if q == code_l or q == symbol_base or q == name_l:
        return 0
    if code_l.startswith(q) or symbol_base.startswith(q):
        return 1
    if name_l.startswith(q):
        return 2
    if q in name_l:
        return 3
    if q in code_l:
        return 4
    return None


def _is_searchable_symbol(symbol: str, exchange: str) -> bool:
    """Keep US-listed and TW-listed quotes, dropping foreign cross-listings and derivatives."""
    if symbol.endswith(".TW") or symbol.endswith(".TWO"):
        return True
    if exchange:
        return exchange.upper() in _US_SEARCH_EXCHANGES
    return "." not in symbol


def _yahoo_symbol_search(query: str, limit: int) -> list[dict[str, Any]]:
    """Query Yahoo Finance's symbol search endpoint for US tickers and company names."""
    global _YAHOO_SEARCH_BLOCKED_UNTIL
    if time.time() < _YAHOO_SEARCH_BLOCKED_UNTIL:
        return []

    quotes: list[Any] = []
    for host in ("query1", "query2"):
        try:
            resp = httpx.get(
                f"https://{host}.finance.yahoo.com/v1/finance/search",
                params={
                    "q": query,
                    "quotesCount": max(limit, 8),
                    "newsCount": 0,
                    "listsCount": 0,
                },
                headers=_YAHOO_SEARCH_HEADERS,
                timeout=8.0,
            )
            resp.raise_for_status()
            quotes = resp.json().get("quotes") or []
            break
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 429:
                _YAHOO_SEARCH_BLOCKED_UNTIL = time.time() + 120.0
                logger.warning("Yahoo symbol search rate limited; cooling down 120s")
                break
            logger.warning("Yahoo symbol search failed on %s: %s", host, exc)
        except Exception as exc:
            logger.warning("Yahoo symbol search failed on %s: %s", host, exc)

    results: list[dict[str, Any]] = []
    for quote in quotes:
        symbol = str(quote.get("symbol") or "").strip().upper()
        if not symbol:
            continue
        quote_type = str(quote.get("quoteType") or "").upper()
        if quote_type and quote_type not in _SEARCH_QUOTE_TYPES:
            continue
        exchange = str(quote.get("exchange") or "")
        if not _is_searchable_symbol(symbol, exchange):
            continue
        name = " ".join(
            str(quote.get("shortname") or quote.get("longname") or "").split()
        )
        results.append(
            {
                "symbol": symbol,
                "code": symbol,
                "name": name or symbol,
                "market": infer_market(symbol),
                "type": quote_type or "EQUITY",
            }
        )
    return results


def search_symbols(query: str, limit: int = 12) -> list[dict[str, Any]]:
    """Search TW official names/codes and US tickers/company names for quick picks."""
    cleaned = " ".join((query or "").split())
    if not cleaned:
        return []

    cache_key = f"{cleaned.lower()}|{limit}"
    now = time.time()
    cached = _SEARCH_CACHE.get(cache_key)
    if cached and (now - cached[0]) < _SEARCH_CACHE_TTL:
        return [dict(item) for item in cached[1]]

    ranked: list[tuple[int, int, int, dict[str, Any]]] = []
    order = 0

    def add(entry: dict[str, Any], rank: int | None) -> None:
        nonlocal order
        if rank is None:
            return
        ranked.append((rank, order, 0 if entry["market"] == "TW" else 1, entry))
        order += 1

    if has_cjk(cleaned) or cleaned.isdigit():
        query_for_tw = cleaned.replace(" ", "") if has_cjk(cleaned) else cleaned
        for entry in _load_tw_universe():
            add(entry, _match_rank(query_for_tw, entry["code"], entry["name"]))

    try:
        for item in db.get_watchlist():
            add(
                {
                    "symbol": item["symbol"],
                    "code": item["symbol"].split(".")[0],
                    "name": item.get("name") or item["symbol"],
                    "market": item.get("market") or infer_market(item["symbol"]),
                    "type": "EQUITY",
                },
                _match_rank(
                    cleaned.replace(" ", "") if has_cjk(cleaned) else cleaned,
                    item["symbol"],
                    item.get("name") or "",
                ),
            )
    except Exception as exc:
        logger.warning("Watchlist search fallback failed: %s", exc)

    if not has_cjk(cleaned) and not cleaned.isdigit() and len(cleaned) >= 2:
        for quote in _yahoo_symbol_search(cleaned, limit):
            add(
                quote,
                _match_rank(cleaned, quote["symbol"], quote["name"]),
            )

    ranked.sort(key=lambda row: (row[0], row[1], row[2], row[3]["symbol"]))

    results: list[dict[str, Any]] = []
    seen: set[str] = set()
    for _rank, _order, _market_rank, entry in ranked:
        symbol = entry["symbol"].upper()
        if symbol in seen:
            continue
        seen.add(symbol)
        results.append(
            {
                "symbol": symbol,
                "code": entry["code"],
                "name": entry["name"],
                "market": entry["market"],
                "type": entry.get("type", "EQUITY"),
            }
        )
        if len(results) >= limit:
            break

    _SEARCH_CACHE[cache_key] = (now, results)
    if len(_SEARCH_CACHE) > 256:
        for stale_key in sorted(_SEARCH_CACHE, key=lambda k: _SEARCH_CACHE[k][0])[:128]:
            _SEARCH_CACHE.pop(stale_key, None)
    return [dict(item) for item in results]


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
        period = (
            _full_period_for(symbol, interval)
            if mode == "full"
            else PERIOD_CONFIG[interval][mode]
        )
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
            bars = _patch_twii_daily_amount(bars)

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
    if "amount" not in df.columns:
        df["amount"] = 0.0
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
                "amount": "sum",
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
                "amount": float(row["amount"]),
            }
        )
    return result


def get_bars_for_chart(
    symbol: str,
    interval: str,
    limit: int = 1500,
    before_ts: int | None = None,
) -> list[dict[str, Any]]:
    """Return bars for any supported timeframe, auto-fetching if DB cache is empty.

    When ``before_ts`` is given, return the ``limit`` newest bars strictly
    before that timestamp instead of the newest bars overall (used by the
    chart's load-older paging).
    """
    if interval not in SUPPORTED_INTERVALS:
        raise ValueError(f"Unsupported interval: {interval}")

    market = infer_market(symbol)
    if interval in ("1w", "1mo"):
        daily_bars = db.get_bars(symbol, "1d", limit=DAILY_RESAMPLE_LIMIT)
        needs_proxy_upgrade = (
            _uses_volume_patch(symbol, "1d")
            and daily_bars
            and all(b["volume"] <= 0 for b in daily_bars)
        )
        if not daily_bars or needs_proxy_upgrade:
            fetch_and_store(symbol, intervals=["1d"], full=True)
            daily_bars = db.get_bars(symbol, "1d", limit=DAILY_RESAMPLE_LIMIT)
        if symbol == TWII_SYMBOL and _repair_twii_daily_amount():
            daily_bars = db.get_bars(symbol, "1d", limit=DAILY_RESAMPLE_LIMIT)
        resampled = _resample_daily_bars(daily_bars, interval, market)
        if before_ts is not None:
            resampled = [b for b in resampled if int(b["ts"]) < before_ts]
        return resampled[-limit:]

    if before_ts is not None:
        bars = db.get_bars_before(symbol, interval, before_ts, limit=limit)
        if _repair_twii_intraday_volume(symbol, interval):
            bars = db.get_bars_before(symbol, interval, before_ts, limit=limit)
        if symbol == TWII_SYMBOL and interval == "1d" and _repair_twii_daily_amount():
            bars = db.get_bars_before(symbol, interval, before_ts, limit=limit)
        return bars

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
    if symbol == TWII_SYMBOL and interval == "1d" and _repair_twii_daily_amount():
        bars = db.get_bars(symbol, interval, limit=limit)
    return bars
