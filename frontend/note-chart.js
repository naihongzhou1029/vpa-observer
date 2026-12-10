// Interactive chart pane for the investment note editor.
// Mirrors the main VPA-Observer chart (candles + volume + VAP profile) at a
// smaller scale, and can render its current viewport into a WebP data URL so
// the note editor can embed the exact view as Markdown.

const TF_LABELS = {
  "5m": "5m",
  "15m": "15m",
  "60m": "60m",
  "1d": "日K",
  "1w": "週K",
  "1mo": "月K",
};

const GRADE_LABELS = {
  ultra_high: "超大量",
  high: "高量",
  normal: "均量",
  low: "縮量",
};

const TZ_BY_MARKET = { TW: "Asia/Taipei", US: "America/New_York" };

const dateKeyFormatters = new Map();

function localDateKey(tsSec, market) {
  const tz = TZ_BY_MARKET[market] || TZ_BY_MARKET.US;
  let fmt = dateKeyFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dateKeyFormatters.set(tz, fmt);
  }
  const parts = fmt.formatToParts(new Date(tsSec * 1000));
  const pick = (type) => {
    const part = parts.find((p) => p.type === type);
    return part ? part.value : "";
  };
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

function formatTimestamp(tsSec, interval, market) {
  const dt = new Date(tsSec * 1000);
  const tz = TZ_BY_MARKET[market] || TZ_BY_MARKET.US;
  const isIntraday = interval === "5m" || interval === "15m" || interval === "60m";
  const opts = isIntraday
    ? {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }
    : { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" };
  return new Intl.DateTimeFormat("zh-TW", opts).format(dt);
}

function formatVolume(vol) {
  if (!Number.isFinite(vol)) return "--";
  if (vol >= 1e8) return `${(vol / 1e8).toFixed(2)}億`;
  if (vol >= 1e4) return `${(vol / 1e4).toFixed(1)}萬`;
  return Math.round(vol).toLocaleString();
}

function formatPrice(val) {
  if (val == null || !Number.isFinite(val)) return "--";
  return val >= 100 ? val.toFixed(2) : val.toFixed(3).replace(/0$/, "");
}

function getBarBaseVolume(bar) {
  if (!bar) return null;
  if (bar.vol_ma20 != null && Number.isFinite(bar.vol_ma20)) return bar.vol_ma20;
  if (bar.vol_ratio > 0 && Number.isFinite(bar.volume)) return bar.volume / bar.vol_ratio;
  return null;
}

function volumeColorForBar(bar) {
  if (bar.volume_grade === "ultra_high") return "#e040fb";
  if (bar.volume_grade === "high") return "#f59e0b";
  if (bar.volume_grade === "normal") return "rgba(56, 189, 248, 0.72)";
  return "rgba(92, 107, 127, 0.45)";
}

function markerColorForGrade(grade) {
  if (grade === "ultra_high") return "#e040fb";
  if (grade === "high") return "#f59e0b";
  if (grade === "normal") return "#38bdf8";
  return "#5c6b7f";
}

const PALETTE = {
  up: "#ef4444",
  down: "#22c55e",
  upVap: "rgba(239, 68, 68, 0.46)",
  downVap: "rgba(34, 197, 94, 0.42)",
};

function computeVisibleVap(visibleBars, numBins) {
  if (!visibleBars.length) return null;

  let minPrice = Infinity;
  let maxPrice = -Infinity;
  for (const bar of visibleBars) {
    if (bar.low < minPrice) minPrice = bar.low;
    if (bar.high > maxPrice) maxPrice = bar.high;
  }
  if (!Number.isFinite(minPrice) || !Number.isFinite(maxPrice) || maxPrice <= minPrice) {
    return null;
  }

  const binSize = (maxPrice - minPrice) / numBins;
  const bins = Array.from({ length: numBins }, (_, index) => ({
    low: minPrice + index * binSize,
    high: minPrice + (index + 1) * binSize,
    mid: minPrice + (index + 0.5) * binSize,
    upVol: 0,
    downVol: 0,
    totalVol: 0,
  }));

  for (const bar of visibleBars) {
    if (bar.volume <= 0) continue;
    const startBin = Math.max(
      0,
      Math.min(numBins - 1, Math.floor((bar.low - minPrice) / binSize))
    );
    const endBin = Math.max(
      0,
      Math.min(numBins - 1, Math.floor((bar.high - minPrice) / binSize))
    );
    const typical = (bar.high + bar.low + bar.close) / 3;
    const isUp = bar.close >= bar.open;

    let weightSum = 0;
    const weights = [];
    for (let i = startBin; i <= endBin; i += 1) {
      const dist = Math.abs(bins[i].mid - typical);
      const span = Math.max(bar.high - bar.low, binSize);
      const weight = Math.max(0.15, 1 - dist / (span + binSize));
      weights.push(weight);
      weightSum += weight;
    }

    for (let idx = 0, i = startBin; i <= endBin; i += 1, idx += 1) {
      const alloc = bar.volume * (weights[idx] / weightSum);
      if (isUp) bins[i].upVol += alloc;
      else bins[i].downVol += alloc;
      bins[i].totalVol += alloc;
    }
  }

  let maxBinVol = 0;
  let pocIdx = 0;
  let totalAllVol = 0;
  for (let i = 0; i < bins.length; i += 1) {
    totalAllVol += bins[i].totalVol;
    if (bins[i].totalVol > maxBinVol) {
      maxBinVol = bins[i].totalVol;
      pocIdx = i;
    }
  }
  if (maxBinVol <= 0 || totalAllVol <= 0) return null;

  let vaVol = bins[pocIdx].totalVol;
  let lo = pocIdx;
  let hi = pocIdx;
  const targetVaVol = totalAllVol * 0.7;
  while (vaVol < targetVaVol && (lo > 0 || hi < bins.length - 1)) {
    const leftVol = lo > 0 ? bins[lo - 1].totalVol : -1;
    const rightVol = hi < bins.length - 1 ? bins[hi + 1].totalVol : -1;
    if (rightVol >= leftVol) {
      hi += 1;
      vaVol += bins[hi].totalVol;
    } else {
      lo -= 1;
      vaVol += bins[lo].totalVol;
    }
  }

  return {
    bins,
    maxBinVol,
    pocPrice: bins[pocIdx].mid,
    vahPrice: bins[hi].high,
    valPrice: bins[lo].low,
  };
}

function compactVapBins() {
  return 40;
}

export function createNoteChart({ container, vapCanvas, legendEl, readoutEl, statusEl }) {
  const vapCtx = vapCanvas.getContext("2d");
  const state = {
    symbol: "",
    name: "",
    market: "US",
    interval: "1d",
    noteDate: "",
    bars: [],
    barMap: new Map(),
    markers: [],
    lastBar: null,
    focusBar: null,
    loading: false,
    seq: 0,
  };

  const chart = window.LightweightCharts.createChart(container, {
    layout: {
      background: { type: "solid", color: "#0b0f17" },
      textColor: "#9ca3af",
      fontSize: 12,
    },
    grid: {
      vertLines: { color: "rgba(36, 48, 71, 0.45)" },
      horzLines: { color: "rgba(36, 48, 71, 0.45)" },
    },
    crosshair: {
      mode: window.LightweightCharts.CrosshairMode.Normal,
      vertLine: { color: "rgba(56, 189, 248, 0.4)", labelBackgroundColor: "#1f2937" },
      horzLine: { color: "rgba(56, 189, 248, 0.4)", labelBackgroundColor: "#1f2937" },
    },
    rightPriceScale: {
      borderColor: "#243047",
      scaleMargins: { top: 0.08, bottom: 0.26 },
    },
    timeScale: {
      borderColor: "#243047",
      timeVisible: false,
      secondsVisible: false,
      rightOffset: 4,
    },
    localization: {
      timeFormatter: (ts) => formatTimestamp(ts, state.interval, state.market),
    },
  });

  const candleSeries = chart.addCandlestickSeries({
    upColor: PALETTE.up,
    downColor: PALETTE.down,
    borderUpColor: PALETTE.up,
    borderDownColor: PALETTE.down,
    wickUpColor: PALETTE.up,
    wickDownColor: PALETTE.down,
  });

  const volumeSeries = chart.addHistogramSeries({
    priceFormat: { type: "volume" },
    priceScaleId: "",
    priceLineVisible: false,
    lastValueVisible: false,
  });
  volumeSeries.priceScale().applyOptions({ scaleMargins: { top: 0.78, bottom: 0 } });

  const volMaSeries = chart.addLineSeries({
    priceFormat: { type: "volume" },
    priceScaleId: "",
    color: "rgba(255, 255, 255, 0.85)",
    lineWidth: 1,
    lineStyle: window.LightweightCharts.LineStyle.Dashed,
    priceLineVisible: false,
    lastValueVisible: false,
    crosshairMarkerVisible: false,
  });
  volMaSeries.priceScale().applyOptions({ scaleMargins: { top: 0.78, bottom: 0 } });

  let vapRaf = null;
  function scheduleVap() {
    if (vapRaf) cancelAnimationFrame(vapRaf);
    vapRaf = requestAnimationFrame(drawVap);
  }

  function drawVap() {
    const dpr = window.devicePixelRatio || 1;
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (!width || !height) return;
    if (
      vapCanvas.width !== Math.floor(width * dpr) ||
      vapCanvas.height !== Math.floor(height * dpr)
    ) {
      vapCanvas.width = Math.floor(width * dpr);
      vapCanvas.height = Math.floor(height * dpr);
      vapCanvas.style.width = `${width}px`;
      vapCanvas.style.height = `${height}px`;
    }

    vapCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    vapCtx.clearRect(0, 0, width, height);

    if (!state.bars.length) {
      if (readoutEl) readoutEl.classList.add("hidden");
      return;
    }

    const logicalRange = chart.timeScale().getVisibleLogicalRange();
    if (!logicalRange) return;

    const fromIdx = Math.max(0, Math.floor(logicalRange.from));
    const toIdx = Math.min(state.bars.length - 1, Math.ceil(logicalRange.to));
    if (toIdx < fromIdx) return;

    const visibleBars = state.bars.slice(fromIdx, toIdx + 1);
    const vap = computeVisibleVap(visibleBars, compactVapBins());
    if (!vap) {
      if (readoutEl) readoutEl.classList.add("hidden");
      return;
    }

    const priceScaleWidth = chart.priceScale("right").width() || 60;
    const plotRight = Math.max(100, width - priceScaleWidth);
    const compact = width <= 620;
    const maxBarWidth = Math.min(compact ? 110 : 170, plotRight * 0.24);

    for (const bin of vap.bins) {
      if (bin.totalVol <= 0) continue;
      const yTop = candleSeries.priceToCoordinate(bin.high);
      const yBot = candleSeries.priceToCoordinate(bin.low);
      if (yTop == null || yBot == null) continue;
      const topPx = Math.min(yTop, yBot);
      const barH = Math.max(1.2, Math.abs(yBot - yTop) - 1);
      const totalW = (bin.totalVol / vap.maxBinVol) * maxBarWidth;
      const upW = (bin.upVol / bin.totalVol) * totalW;

      vapCtx.fillStyle = PALETTE.upVap;
      vapCtx.fillRect(plotRight - upW, topPx, upW, barH);
      vapCtx.fillStyle = PALETTE.downVap;
      vapCtx.fillRect(plotRight - totalW, topPx, totalW - upW, barH);
    }

    const yVah = candleSeries.priceToCoordinate(vap.vahPrice);
    const yVal = candleSeries.priceToCoordinate(vap.valPrice);
    vapCtx.save();
    vapCtx.setLineDash([4, 4]);
    vapCtx.strokeStyle = "rgba(148, 163, 184, 0.45)";
    vapCtx.lineWidth = 1;
    for (const yLine of [yVah, yVal]) {
      if (yLine == null) continue;
      vapCtx.beginPath();
      vapCtx.moveTo(plotRight - maxBarWidth * 1.2, yLine);
      vapCtx.lineTo(plotRight, yLine);
      vapCtx.stroke();
    }

    const yPoc = candleSeries.priceToCoordinate(vap.pocPrice);
    if (yPoc != null) {
      vapCtx.setLineDash([6, 4]);
      vapCtx.strokeStyle = "#f59e0b";
      vapCtx.lineWidth = 1.2;
      vapCtx.beginPath();
      vapCtx.moveTo(0, yPoc);
      vapCtx.lineTo(plotRight, yPoc);
      vapCtx.stroke();
      vapCtx.fillStyle = "#f59e0b";
      vapCtx.font = `${compact ? "600 10px" : "600 11px"} -apple-system, sans-serif`;
      vapCtx.textAlign = "right";
      vapCtx.fillText(`POC ${formatPrice(vap.pocPrice)}`, plotRight - 8, yPoc - 5);
    }
    vapCtx.restore();

    if (readoutEl) {
      readoutEl.classList.remove("hidden");
      readoutEl.style.right = `${priceScaleWidth + 8}px`;
      readoutEl.innerHTML = `<span class="nc-poc">POC ${formatPrice(
        vap.pocPrice
      )}</span> · VA70% [${formatPrice(vap.valPrice)} 至 ${formatPrice(vap.vahPrice)}]`;
    }
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (ch) => {
      return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      }[ch];
    });
  }

  function updateLegend(bar) {
    if (!legendEl) return;
    if (!bar) {
      legendEl.innerHTML = `<div class="nc-legend-empty">尚未載入線圖</div>`;
      return;
    }
    const idx = state.bars.indexOf(bar);
    const prevClose = idx > 0 ? state.bars[idx - 1].close : bar.open;
    const change = prevClose > 0 ? ((bar.close - prevClose) / prevClose) * 100 : 0;
    const color = bar.close >= prevClose ? PALETTE.up : PALETTE.down;
    const baseVol = getBarBaseVolume(bar);
    const trRatio =
      bar.tr_ratio != null ? bar.tr_ratio : bar.spread_ratio != null ? bar.spread_ratio : 1;
    const gradeText = GRADE_LABELS[bar.volume_grade] || bar.volume_grade || "";

    legendEl.innerHTML = `
      <div class="nc-legend-head">
        <span class="nc-symbol">${escapeHtml(state.symbol)}</span>
        <span class="nc-name">${escapeHtml(
          state.name && state.name !== state.symbol ? state.name : ""
        )}</span>
        <span class="nc-tf">${escapeHtml(TF_LABELS[state.interval] || state.interval)}</span>
        <span class="nc-time">${escapeHtml(
          formatTimestamp(bar.time, state.interval, state.market)
        )}</span>
      </div>
      <div class="nc-legend-ohlc">
        <span>開 <b>${formatPrice(bar.open)}</b></span>
        <span>高 <b>${formatPrice(bar.high)}</b></span>
        <span>低 <b>${formatPrice(bar.low)}</b></span>
        <span>收 <b style="color:${color}">${formatPrice(bar.close)}</b></span>
        <span style="color:${color}">${change >= 0 ? "+" : ""}${change.toFixed(2)}%</span>
      </div>
      <div class="nc-legend-vol">
        <span>量 <b>${formatVolume(bar.volume)}</b></span>
        <span class="nc-dim">20MA ${baseVol != null ? formatVolume(baseVol) : "--"}</span>
        <span>量比 <b>${Number(bar.vol_ratio || 0).toFixed(2)}x</b></span>
        <span class="nc-dim">TR ${Number(trRatio).toFixed(2)}x</span>
        <span class="nc-grade ${escapeHtml(bar.volume_grade || "")}">${escapeHtml(
          gradeText
        )}</span>
      </div>
    `;
  }

  function applySeriesData() {
    const candleData = state.bars.map((bar) => ({
      time: bar.time,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
    }));
    const volumeData = state.bars.map((bar) => ({
      time: bar.time,
      value: bar.volume,
      color: volumeColorForBar(bar),
    }));
    const volMaData = state.bars
      .map((bar) => {
        const base = getBarBaseVolume(bar);
        return base != null ? { time: bar.time, value: base } : null;
      })
      .filter(Boolean);

    candleSeries.setData(candleData);
    volumeSeries.setData(volumeData);
    volMaSeries.setData(volMaData);

    const styledMarkers = state.markers.map((marker) => {
      const bar = state.barMap.get(marker.time);
      const grade = marker.volume_grade || (bar ? bar.volume_grade : "normal");
      return {
        time: marker.time,
        position: marker.position,
        color: markerColorForGrade(grade),
        shape: marker.position === "belowBar" ? "arrowUp" : "arrowDown",
        text: "",
        size: 0.6,
      };
    });
    candleSeries.setMarkers(styledMarkers);

    if (state.bars.length) {
      state.lastBar = state.bars[state.bars.length - 1];
      updateLegend(state.lastBar);
    } else {
      state.lastBar = null;
      updateLegend(null);
    }
    scheduleVap();
  }

  function setVisibleRangeForDate() {
    const total = state.bars.length;
    if (!total) return;
    let targetIdx = -1;
    if (state.noteDate) {
      for (let i = total - 1; i >= 0; i -= 1) {
        if (localDateKey(state.bars[i].time, state.market) <= state.noteDate) {
          targetIdx = i;
          break;
        }
      }
    }
    if (targetIdx < 0) targetIdx = total - 1;
    const span = state.interval === "1w" || state.interval === "1mo" ? 90 : 130;
    const from = Math.max(0, targetIdx - span);
    const to = Math.min(total + 4, targetIdx + (targetIdx >= total - 1 ? 5 : 12));
    chart.timeScale().setVisibleLogicalRange({ from, to });
    state.focusBar = state.bars[targetIdx] || state.lastBar;
    updateLegend(state.focusBar);
  }

  async function load(symbol, interval = "1d", noteDate = "") {
    const seq = ++state.seq;
    state.interval = interval;
    state.noteDate = noteDate;
    state.loading = true;
    if (statusEl) {
      statusEl.classList.remove("hidden");
      statusEl.textContent = `載入 ${symbol} ${TF_LABELS[interval] || interval}…`;
    }
    try {
      const resp = await fetch(
        `/api/bars?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(
          interval
        )}&limit=1200`,
        { cache: "no-store" }
      );
      if (!resp.ok) {
        let detail = resp.statusText;
        try {
          const body = await resp.json();
          detail = body.detail || detail;
        } catch (_) {}
        throw new Error(detail);
      }
      const data = await resp.json();
      if (seq !== state.seq) return;
      state.symbol = data.symbol || symbol;
      state.name = data.name || "";
      state.market = data.market || state.market;
      state.bars = data.bars || [];
      state.markers = data.vpa_markers || [];
      state.barMap = new Map(state.bars.map((bar) => [bar.time, bar]));
      chart.applyOptions({
        timeScale: {
          timeVisible: interval === "5m" || interval === "15m" || interval === "60m",
        },
      });
      applySeriesData();
      setVisibleRangeForDate();
      if (readoutEl) readoutEl.classList.remove("hidden");
      return true;
    } catch (err) {
      if (seq === state.seq && statusEl) {
        statusEl.classList.remove("hidden");
        statusEl.textContent = `線圖載入失敗：${err.message}`;
      }
      return false;
    } finally {
      if (seq === state.seq) {
        state.loading = false;
        if (statusEl && statusEl.textContent.indexOf("失敗") === -1) {
          statusEl.classList.add("hidden");
        }
      }
    }
  }

  chart.timeScale().subscribeVisibleLogicalRangeChange(scheduleVap);
  chart.subscribeCrosshairMove((param) => {
    if (!param || !param.time) {
      updateLegend(state.focusBar || state.lastBar);
      return;
    }
    const bar = state.barMap.get(param.time);
    if (bar) updateLegend(bar);
  });

  const resizeObserver = new ResizeObserver(() => {
    chart.applyOptions({
      width: container.clientWidth,
      height: container.clientHeight,
    });
    scheduleVap();
  });
  resizeObserver.observe(container);

  return {
    load,
    chart,
    getState: () => state,
    resize() {
      chart.applyOptions({
        width: container.clientWidth,
        height: container.clientHeight,
      });
      scheduleVap();
    },
  };
}
