"""Volume Price Analysis (VPA) engine based on Anna Coulling principles."""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd


def _classify_volume_grade(vol_ratio: float) -> str:
    """Classify volume relative to 20-period average."""
    if vol_ratio >= 2.0:
        return "ultra_high"
    if vol_ratio >= 1.3:
        return "high"
    if vol_ratio >= 0.7:
        return "normal"
    return "low"


DIVERGENCE_MIN_RATIO = 1.5
VOLUME_DOMINANCE_FACTOR = 1.5


def _detect_signal(row: pd.Series) -> tuple[str, str, str, str, str]:
    """Detect a volume-price divergence on a single bar.

    Only the heavy-volume stall is flagged: volume is elevated
    (>= DIVERGENCE_MIN_RATIO) and dominates the net move by at least
    VOLUME_DOMINANCE_FACTOR. Bars where both ratios move together are
    validated and stay unmarked.

    Returns: (signal_code, signal_label, signal_desc, marker_position, marker_shape)
    """
    vol_ratio = float(row["vol_ratio"])
    move_ratio = float(row["net_move_ratio"])

    if vol_ratio >= DIVERGENCE_MIN_RATIO and vol_ratio >= move_ratio * VOLUME_DOMINANCE_FACTOR:
        return (
            "effort_no_result",
            "量大價滯",
            "成交量明顯放大，但收盤淨變動相對落後（努力無結果）。",
            "aboveBar",
            "square",
        )
    return ("", "", "", "", "")


def analyze_vpa(
    bars: list[dict[str, Any]], metric: str = "volume"
) -> dict[str, Any]:
    """Compute VPA metrics, volume grades, and chart markers for OHLCV bars.

    ``metric`` selects the series behind vol_ma20 / vol_ratio / grades /
    signals: ``"volume"`` (shares, or Yahoo lots for ^TWII) or ``"amount"``
    (turnover NT$). Raw ``volume`` and ``amount`` are always returned.

    Bars whose trailing 20-bar window holds no nonzero metric at all (e.g.
    ^SOX before its SOXX volume proxy starts in 2001) have no volume data:
    they get grade ``"none"``, ``metric_available=False`` and a null ratio
    instead of a fabricated 1.0x baseline. The 20-period mean itself only
    averages bars with a nonzero metric, so zero/no-data bars neither
    dilute the baseline nor inflate the first bar after a gap.
    """
    if not bars:
        return {
            "bars": [],
            "markers": [],
            "summary": {
                "bar_count": 0,
                "signal_counts": {},
                "latest": None,
            },
        }

    metric_key = "amount" if metric == "amount" else "volume"
    df = pd.DataFrame(bars)
    for col in ("volume", "amount"):
        if col not in df.columns:
            df[col] = 0.0
        df[col] = pd.to_numeric(df[col], errors="coerce").fillna(0.0)
    df["body"] = (df["close"] - df["open"]).abs()
    prev_close = df["close"].shift(1)
    # 幅比：收盤相對前收盤的淨位移 |收 − 前收|（等於實體加跳空），
    # 以 20 期平均同值為基準；首根沒有前收，退回首根實體 |收 − 開|。
    df["net_move"] = (df["close"] - prev_close).abs().fillna(df["body"])
    df["metric_value"] = df[metric_key]
    # Mean over nonzero bars only: zero/no-data bars must not dilute the
    # baseline (a first real bar after a long zero stretch would otherwise
    # read as an automatic ~20x spike).
    df["vol_ma20"] = (
        df[metric_key]
        .where(df[metric_key] > 0)
        .rolling(window=20, min_periods=1)
        .mean()
        .fillna(0.0)
    )
    df["metric_ma20"] = df["vol_ma20"]
    df["metric_available"] = df["vol_ma20"] > 0
    df["net_move_ma20"] = df["net_move"].rolling(window=20, min_periods=1).mean()

    df["vol_ratio"] = np.where(
        df["vol_ma20"] > 0, df[metric_key] / df["vol_ma20"], 1.0
    )
    df["metric_ratio"] = df["vol_ratio"]
    df["net_move_ratio"] = np.where(
        df["net_move_ma20"] > 0, df["net_move"] / df["net_move_ma20"], 1.0
    )

    enriched_bars: list[dict[str, Any]] = []
    markers: list[dict[str, Any]] = []
    signal_counts: dict[str, int] = {}

    for idx, row in df.iterrows():
        available = bool(row["metric_available"])
        vol_ratio = round(float(row["vol_ratio"]), 2) if available else None
        net_move = round(float(row["net_move"]), 4)
        net_move_ma20 = round(float(row["net_move_ma20"]), 4)
        net_move_ratio = round(float(row["net_move_ratio"]), 2)
        grade = _classify_volume_grade(vol_ratio) if available else "none"
        # Skip signal detection on the very first 3 warmup bars
        if idx >= 3 and row[metric_key] > 0:
            sig_code, sig_label, sig_desc, m_pos, m_shape = _detect_signal(row)
        else:
            sig_code, sig_label, sig_desc, m_pos, m_shape = ("", "", "", "", "")

        bar_ts = int(row["ts"])
        enriched_bars.append(
            {
                "time": bar_ts,
                "open": round(float(row["open"]), 4),
                "high": round(float(row["high"]), 4),
                "low": round(float(row["low"]), 4),
                "close": round(float(row["close"]), 4),
                "volume": float(row["volume"]),
                "amount": float(row["amount"]),
                "metric_value": float(row["metric_value"]),
                "metric_available": available,
                "metric_ma20": round(float(row["metric_ma20"]), 2),
                "metric_ratio": vol_ratio,
                "vol_ma20": round(float(row["vol_ma20"]), 2),
                "vol_ratio": vol_ratio,
                "net_move": net_move,
                "net_move_ma20": net_move_ma20,
                "net_move_ratio": net_move_ratio,
                "volume_grade": grade,
                "signal": sig_code,
                "signal_label": sig_label,
                "signal_desc": sig_desc,
            }
        )

        if sig_code:
            signal_counts[sig_label] = signal_counts.get(sig_label, 0) + 1
            markers.append(
                {
                    "time": bar_ts,
                    "position": m_pos,
                    "shape": m_shape,
                    "signal": sig_code,
                    "volume_grade": grade,
                    "text": sig_label,
                }
            )

    return {
        "bars": enriched_bars,
        "markers": markers,
        "summary": {
            "bar_count": len(enriched_bars),
            "signal_counts": signal_counts,
            "latest": enriched_bars[-1] if enriched_bars else None,
        },
    }
