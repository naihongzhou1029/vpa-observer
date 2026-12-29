"""Per-bar volume-at-price (VAP) profiles for the click-to-highlight feature."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any, Iterator
from zoneinfo import ZoneInfo

import pandas as pd

from backend import db, fetcher

MARKET_TZ = {
    "TW": ZoneInfo("Asia/Taipei"),
    "US": ZoneInfo("America/New_York"),
}
INTRADAY_SECONDS = {"5m": 300, "15m": 900, "60m": 3600}


def _round_price(value: float) -> float:
    return round(float(value), 4)


def _round_volume(value: float) -> float:
    return round(float(value), 2)


def build_volume_profile(
    bars: list[dict[str, Any]],
    low_price: float,
    high_price: float,
    num_bins: int,
    metric_key: str = "volume",
) -> dict[str, Any] | None:
    """Build a volume profile between low_price and high_price from source bars.

    Each source bar's metric value (volume or amount) is spread across the
    price bins it touches with a triangular weight peaking at its typical
    price, mirroring the frontend's visible-range VAP model.
    """
    if not bars or num_bins < 2:
        return None
    if not (high_price > low_price):
        return None

    bin_size = (high_price - low_price) / num_bins
    if bin_size <= 0:
        return None

    bins: list[dict[str, float]] = [
        {
            "low": low_price + i * bin_size,
            "high": low_price + (i + 1) * bin_size,
            "mid": low_price + (i + 0.5) * bin_size,
            "upVol": 0.0,
            "downVol": 0.0,
            "totalVol": 0.0,
        }
        for i in range(num_bins)
    ]

    for bar in bars:
        volume = float(bar.get(metric_key) or 0.0)
        if volume <= 0:
            continue
        bar_low = float(bar["low"])
        bar_high = float(bar["high"])
        bar_open = float(bar["open"])
        bar_close = float(bar["close"])
        start_bin = max(0, min(num_bins - 1, int((bar_low - low_price) // bin_size)))
        end_bin = max(0, min(num_bins - 1, int((bar_high - low_price) // bin_size)))
        typical = (bar_high + bar_low + bar_close) / 3.0
        is_up = bar_close >= bar_open
        span = max(bar_high - bar_low, bin_size)
        weights: list[float] = []
        weight_sum = 0.0
        for i in range(start_bin, end_bin + 1):
            dist = abs(bins[i]["mid"] - typical)
            weight = max(0.15, 1.0 - dist / (span + bin_size))
            weights.append(weight)
            weight_sum += weight
        if weight_sum <= 0:
            continue
        for offset, i in enumerate(range(start_bin, end_bin + 1)):
            alloc = volume * (weights[offset] / weight_sum)
            if is_up:
                bins[i]["upVol"] += alloc
            else:
                bins[i]["downVol"] += alloc
            bins[i]["totalVol"] += alloc

    max_bin_vol = max(b["totalVol"] for b in bins)
    total_volume = sum(b["totalVol"] for b in bins)
    if max_bin_vol <= 0 or total_volume <= 0:
        return None

    poc_idx = max(range(num_bins), key=lambda i: bins[i]["totalVol"])
    va_vol = bins[poc_idx]["totalVol"]
    lo = poc_idx
    hi = poc_idx
    target_va_vol = total_volume * 0.7
    while va_vol < target_va_vol and (lo > 0 or hi < num_bins - 1):
        left_vol = bins[lo - 1]["totalVol"] if lo > 0 else -1.0
        right_vol = bins[hi + 1]["totalVol"] if hi < num_bins - 1 else -1.0
        if right_vol >= left_vol:
            hi += 1
            va_vol += bins[hi]["totalVol"]
        else:
            lo -= 1
            va_vol += bins[lo]["totalVol"]

    return {
        "bins": [
            {
                "low": _round_price(b["low"]),
                "high": _round_price(b["high"]),
                "mid": _round_price(b["mid"]),
                "upVol": _round_volume(b["upVol"]),
                "downVol": _round_volume(b["downVol"]),
                "totalVol": _round_volume(b["totalVol"]),
            }
            for b in bins
        ],
        "maxBinVol": _round_volume(max_bin_vol),
        "totalVolume": _round_volume(total_volume),
        "pocPrice": _round_price(bins[poc_idx]["mid"]),
        "vahPrice": _round_price(bins[hi]["high"]),
        "valPrice": _round_price(bins[lo]["low"]),
    }


def _market_day_bounds(ts: int, market: str) -> tuple[int, int]:
    """Return the [start, end) epoch-second bounds of the market-local day."""
    tz = MARKET_TZ.get(market, MARKET_TZ["US"])
    local = datetime.fromtimestamp(ts, tz=tz)
    start = datetime(local.year, local.month, local.day, tzinfo=tz)
    end = start + timedelta(days=1)
    return int(start.timestamp()), int(end.timestamp())


def _positive_volume(
    bars: list[dict[str, Any]], metric_key: str = "volume"
) -> list[dict[str, Any]]:
    return [b for b in bars if float(b.get(metric_key) or 0.0) > 0]


def _period_constituents(
    symbol: str, market: str, interval: str, bar_time: int
) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    """Aggregate daily bars into the weekly/monthly period that matches bar_time."""
    daily_bars = fetcher.get_bars_for_chart(
        symbol, "1d", limit=fetcher.DAILY_RESAMPLE_LIMIT
    )
    if not daily_bars:
        return None, []
    tz_name = "Asia/Taipei" if market == "TW" else "America/New_York"
    df = pd.DataFrame(daily_bars)
    dt_index = pd.to_datetime(df["ts"], unit="s", utc=True).dt.tz_convert(tz_name)
    df.index = dt_index
    rule = "W-FRI" if interval == "1w" else "ME"

    for label, group in df.resample(rule):
        if group.empty:
            continue
        label_ts = int(label.tz_convert("UTC").timestamp())
        if label_ts != int(bar_time):
            continue
        records = sorted(
            (
                {
                    "ts": int(row["ts"]),
                    "open": float(row["open"]),
                    "high": float(row["high"]),
                    "low": float(row["low"]),
                    "close": float(row["close"]),
                    "volume": float(row["volume"]),
                    "amount": float(row.get("amount") or 0.0),
                }
                for _, row in group.iterrows()
            ),
            key=lambda r: r["ts"],
        )
        if not records:
            return None, []
        parent = {
            "ts": int(bar_time),
            "open": records[0]["open"],
            "high": max(r["high"] for r in records),
            "low": min(r["low"] for r in records),
            "close": records[-1]["close"],
            "volume": sum(r["volume"] for r in records),
            "amount": sum(r["amount"] for r in records),
        }
        return parent, records
    return None, []


def _candidate_sources(
    symbol: str, market: str, interval: str, bar_time: int, metric_key: str = "volume"
) -> Iterator[tuple[dict[str, Any], list[dict[str, Any]], str]]:
    """Yield (parent bar, source bars, source label) candidates in priority order."""
    if interval == "1d":
        parent_bars = db.get_bars_between(symbol, "1d", bar_time, bar_time)
        if not parent_bars:
            return
        parent = parent_bars[0]
        start_ts, end_ts = _market_day_bounds(bar_time, market)
        for src_interval in ("5m", "15m", "60m"):
            src_bars = _positive_volume(
                db.get_bars_between(symbol, src_interval, start_ts, end_ts - 1),
                metric_key,
            )
            if src_bars:
                yield parent, src_bars, src_interval
        yield parent, [parent], "ohlc"
        return

    if interval in ("1w", "1mo"):
        parent, constituents = _period_constituents(symbol, market, interval, bar_time)
        if parent:
            yield parent, _positive_volume(constituents, metric_key), "1d"
        return

    if interval in INTRADAY_SECONDS:
        parent_bars = db.get_bars_between(symbol, interval, bar_time, bar_time)
        if not parent_bars:
            return
        parent = parent_bars[0]
        if interval != "5m":
            finer = _positive_volume(
                db.get_bars_between(
                    symbol,
                    "5m",
                    bar_time,
                    bar_time + INTRADAY_SECONDS[interval] - 1,
                ),
                metric_key,
            )
            if finer:
                yield parent, finer, "5m"
        yield parent, [parent], "ohlc"


def compute_bar_vap(
    symbol: str,
    market: str,
    interval: str,
    bar_time: int,
    num_bins: int = 40,
    metric: str = "volume",
) -> dict[str, Any] | None:
    """Return the VAP profile payload for one clicked bar, or None when unavailable.

    ``metric`` is ``"amount"`` or ``"volume"``; an amount profile whose
    parent bar has no stored turnover falls back to volume so a click on a
    sparse bar still returns a profile (the payload's ``metric`` says which).
    """
    attempts = ["amount", "volume"] if metric == "amount" else ["volume"]
    for metric_key in attempts:
        for parent, source_bars, source_label in _candidate_sources(
            symbol, market, interval, bar_time, metric_key
        ):
            if source_label != "ohlc" and source_bars:
                # Source intervals can miss block trades or after-hours
                # volume; rescale the shape so the highlighted profile
                # totals the clicked bar's metric value.
                source_total = sum(
                    float(b.get(metric_key) or 0.0) for b in source_bars
                )
                parent_value = float(parent.get(metric_key) or 0.0)
                if source_total > 0 and parent_value > 0:
                    scale = parent_value / source_total
                    if abs(scale - 1.0) > 1e-6:
                        source_bars = [
                            {
                                **b,
                                metric_key: float(b.get(metric_key) or 0.0) * scale,
                            }
                            for b in source_bars
                        ]
            profile = build_volume_profile(
                source_bars,
                float(parent["low"]),
                float(parent["high"]),
                num_bins,
                metric_key,
            )
            if profile:
                return {
                    **profile,
                    "time": int(bar_time),
                    "interval": interval,
                    "source": source_label,
                    "metric": metric_key,
                }
    return None
