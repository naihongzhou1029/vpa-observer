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

const noteDateLabelFormatter = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "UTC",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
});

function formatNoteDate(dateStr) {
  if (!dateStr) return "";
  const [year, month, day] = String(dateStr).split("-").map(Number);
  return noteDateLabelFormatter.format(new Date(Date.UTC(year, month - 1, day, 12)));
}

function isoWeekKey(dateStr) {
  const [year, month, day] = String(dateStr || "").split("-").map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  const weekday = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - weekday);
  const isoYear = dt.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((dt - yearStart) / 86400000 + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, "0")}`;
}

function notePeriodKey(dateStr, interval) {
  if (interval === "1w") return isoWeekKey(dateStr);
  if (interval === "1mo") return String(dateStr || "").slice(0, 7);
  return dateStr;
}

function todayDateKey(market) {
  return localDateKey(Date.now() / 1000, market);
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
  if (vol >= 1e12) return `${(vol / 1e12).toFixed(2)}兆`;
  if (vol >= 1e8) return `${(vol / 1e8).toFixed(2)}億`;
  if (vol >= 1e4) return `${(vol / 1e4).toFixed(1)}萬`;
  return Math.round(vol).toLocaleString();
}

function getBarMetricValue(bar, metric) {
  if (!bar) return 0;
  const m = metric || "volume";
  if (m === "amount") {
    const amt = Number(bar.amount);
    return Number.isFinite(amt) && amt > 0 ? amt : 0;
  }
  const v = Number(bar.metric_value != null ? bar.metric_value : bar.volume);
  return Number.isFinite(v) ? v : 0;
}

function formatMetricValue(vol, metric, symbol) {
  if (!Number.isFinite(vol)) return "--";
  const suffix =
    metric === "amount" ? "元" : symbol === "^TWII" ? "張" : "股";
  return formatVolume(vol) + suffix;
}

function formatPrice(val) {
  if (val == null || !Number.isFinite(val)) return "--";
  return val >= 100 ? val.toFixed(2) : val.toFixed(3).replace(/0$/, "");
}

function getBarBaseVolume(bar) {
  if (!bar) return null;
  if (bar.metric_ma20 != null && Number.isFinite(bar.metric_ma20)) return bar.metric_ma20;
  if (bar.vol_ma20 != null && Number.isFinite(bar.vol_ma20)) return bar.vol_ma20;
  const ratio =
    bar.metric_ratio != null && Number.isFinite(bar.metric_ratio)
      ? bar.metric_ratio
      : bar.vol_ratio;
  const metricValue = getBarMetricValue(bar);
  if (ratio > 0 && metricValue > 0) return metricValue / ratio;
  return null;
}

function volumeColorForBar(bar) {
  if (bar.volume_grade === "ultra_high") return "#e040fb";
  if (bar.volume_grade === "high") return "#f59e0b";
  if (bar.volume_grade === "normal") return "rgba(56, 189, 248, 0.72)";
  return "rgba(92, 107, 127, 0.45)";
}

function markerStyleForSignal(signal) {
  if (signal === "effort_no_result") {
    return { color: "#f9fafb", shape: "circle", text: "🐢" };
  }
  return { color: "#94a3b8", shape: "circle", text: "" };
}

const PALETTE = {
  up: "#ef4444",
  down: "#22c55e",
  upVap: "rgba(239, 68, 68, 0.46)",
  downVap: "rgba(34, 197, 94, 0.42)",
  upVapStrong: "rgba(239, 68, 68, 0.92)",
  downVapStrong: "rgba(34, 197, 94, 0.88)",
  neutralVapStrong: "rgba(148, 163, 184, 0.88)",
};

function computeVisibleVap(visibleBars, numBins, metric) {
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
    const metricValue = getBarMetricValue(bar, metric);
    if (metricValue <= 0) continue;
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
      const alloc = metricValue * (weights[idx] / weightSum);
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

export function createNoteChart({
  container,
  vapCanvas,
  legendEl,
  readoutEl,
  statusEl,
  starsEl,
  onNoteStarSelect,
  onNoteContextMenu,
}) {
  const vapCtx = vapCanvas.getContext("2d");
  const state = {
    symbol: "",
    name: "",
    market: "US",
    interval: "1d",
    volumeMetric: "volume",
    noteDate: "",
    bars: [],
    barMap: new Map(),
    markers: [],
    lastBar: null,
    focusBar: null,
    loading: false,
    seq: 0,
    selectedBarTime: null,
    selectedVap: null,
    selectedVapLoading: false,
    selectedVapSeq: 0,
    selectedVapBinIdx: null,
    notes: [],
    noteStarItems: [],
    noteStarRaf: null,
  };

  const chart = window.LightweightCharts.createChart(container, {
    layout: {
      background: { type: "solid", color: "#0b0f17" },
      textColor: "#9ca3af",
      fontSize: 14.4,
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

  // ---------------- 投資筆記圖示：與主看盤頁相同，點擊後在左側切換筆記 ----------------
  function clearNoteStars() {
    state.noteStarItems = [];
    if (starsEl) starsEl.innerHTML = "";
  }

  function refreshNoteStarCurrent() {
    for (const item of state.noteStarItems) {
      const isCurrent = item.metas.some((meta) => meta.date === state.noteDate);
      item.el.classList.toggle("is-current", isCurrent);
      if (isCurrent) item.el.setAttribute("aria-current", "true");
      else item.el.removeAttribute("aria-current");
    }
  }

  function buildNoteStars() {
    clearNoteStars();
    if (!starsEl || !state.notes.length || !state.bars.length) return;

    const interval = state.interval;
    const groups = new Map();
    const addMeta = (idx, meta) => {
      if (!Number.isInteger(idx) || idx < 0 || idx >= state.bars.length) return;
      let group = groups.get(idx);
      if (!group) {
        group = { idx, metas: [] };
        groups.set(idx, group);
      }
      group.metas.push(meta);
    };

    if (interval === "1w" || interval === "1mo") {
      const barKeyToIdx = new Map();
      state.bars.forEach((bar, idx) => {
        barKeyToIdx.set(
          notePeriodKey(localDateKey(bar.time, state.market), interval),
          idx
        );
      });
      for (const meta of state.notes) {
        addMeta(barKeyToIdx.get(notePeriodKey(meta.date, interval)), meta);
      }
    } else {
      const dateToIdx = new Map();
      state.bars.forEach((bar, idx) => {
        dateToIdx.set(localDateKey(bar.time, state.market), idx);
      });
      for (const meta of state.notes) {
        addMeta(dateToIdx.get(meta.date), meta);
      }
    }

    for (const group of groups.values()) {
      const metas = group.metas
        .slice()
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
      const latest = metas[metas.length - 1];
      if (!latest) continue;

      const starEl = document.createElement("button");
      starEl.type = "button";
      starEl.className = "note-chart-star";
      starEl.dataset.date = latest.date;
      starEl.dataset.idx = String(group.idx);
      starEl.title =
        metas.length > 1
          ? `${formatNoteDate(metas[0].date)} 起共 ${metas.length} 篇投資筆記，點擊切換`
          : `${formatNoteDate(latest.date)} 投資筆記，點擊切換`;
      starEl.setAttribute(
        "aria-label",
        `${formatNoteDate(latest.date)} 投資筆記，${metas.length} 篇，點擊切換到這篇筆記`
      );

      const glyph = document.createElement("span");
      glyph.className = "note-chart-star-glyph";
      glyph.textContent = latest.emoji || "✏️";
      glyph.setAttribute("aria-hidden", "true");
      starEl.append(glyph);

      if (metas.length > 1) {
        const count = document.createElement("span");
        count.className = "note-chart-star-count";
        count.textContent = String(metas.length);
        count.setAttribute("aria-hidden", "true");
        starEl.append(count);
      }

      // Keep the chart's own click / tap handling (single-bar VAP) out of a
      // star tap: stop the pointer events here, then report the selection.
      starEl.addEventListener("pointerdown", (event) => event.stopPropagation());
      starEl.addEventListener("pointerup", (event) => event.stopPropagation());
      starEl.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const bar = state.bars[group.idx];
        if (bar) {
          state.focusBar = bar;
          updateLegend(bar);
        }
        if (typeof onNoteStarSelect === "function") {
          onNoteStarSelect(latest.date, metas);
        }
      });

      starsEl.append(starEl);
      state.noteStarItems.push({ el: starEl, idx: group.idx, metas });
    }
    refreshNoteStarCurrent();
    scheduleNoteStarLayout();
  }

  function positionNoteStars() {
    if (!starsEl || !state.noteStarItems.length) return;
    const width = container.clientWidth;
    const priceScaleWidth = chart.priceScale("right").width() || 0;
    const plotRight = Math.max(0, width - priceScaleWidth);
    const placements = [];

    for (const item of state.noteStarItems) {
      const bar = state.bars[item.idx];
      if (!bar) {
        item.el.classList.add("is-hidden");
        continue;
      }
      const x = chart.timeScale().timeToCoordinate(bar.time);
      const y = candleSeries.priceToCoordinate(bar.low);
      if (x == null || y == null || x < -14 || x > plotRight + 14) {
        item.el.classList.add("is-hidden");
        continue;
      }
      placements.push({ item, x, top: y + 14 });
    }

    // Same staggering as the main chart: neighbouring notes stay clickable
    // even when their bars are only a few pixels apart when zoomed out.
    placements.sort((a, b) => a.x - b.x || a.top - b.top);
    const coarse =
      (typeof window.matchMedia === "function" &&
        window.matchMedia("(pointer: coarse)").matches) ||
      window.innerWidth <= 900;
    const step = coarse ? 34 : 24;
    const placed = [];
    for (const placement of placements) {
      let top = placement.top;
      let guard = 0;
      while (
        guard < 6 &&
        placed.some(
          (other) =>
            Math.abs(other.x - placement.x) < 18 &&
            Math.abs(other.top - top) < step - 1
        )
      ) {
        top += step;
        guard += 1;
      }
      if (guard >= 6) {
        placement.item.el.classList.add("is-hidden");
        continue;
      }
      placement.item.el.classList.remove("is-hidden");
      placement.item.el.style.left = `${Math.round(placement.x)}px`;
      placement.item.el.style.top = `${Math.round(top)}px`;
      placed.push({ x: placement.x, top });
    }
  }

  function scheduleNoteStarLayout() {
    if (state.noteStarRaf) return;
    state.noteStarRaf = requestAnimationFrame(() => {
      state.noteStarRaf = null;
      positionNoteStars();
    });
  }

  // ---------------- 單根 K 棒分價量：高亮、快取與查詢 ----------------
  let lastCrosshairPoint = null;
  let lastRenderedVapSnapIdx = null;
  let crosshairHorzHidden = false;

  function setCrosshairHorzHidden(hidden) {
    if (crosshairHorzHidden === hidden) return;
    crosshairHorzHidden = hidden;
    chart.applyOptions({
      crosshair: {
        horzLine: {
          visible: !hidden,
          labelVisible: !hidden,
        },
      },
    });
  }

  function buildLocalBarVap(bar) {
    const local = computeVisibleVap([bar], compactVapBins(), state.volumeMetric);
    if (!local) return null;
    return {
      ...local,
      source: "ohlc",
      time: bar.time,
      interval: state.interval,
    };
  }

  function clearBarSelection(redraw = true) {
    const hadSelection = state.selectedBarTime != null;
    state.selectedBarTime = null;
    state.selectedVap = null;
    state.selectedVapLoading = false;
    state.selectedVapSeq += 1;
    state.selectedVapBinIdx = null;
    lastRenderedVapSnapIdx = null;
    setCrosshairHorzHidden(false);
    if (hadSelection) updateLegend(legendDefaultBar());
    if (redraw) scheduleVap();
  }

  async function requestSelectedBarVap(bar) {
    const seq = ++state.selectedVapSeq;
    state.selectedVap = null;
    state.selectedVapLoading = true;
    state.selectedVapBinIdx = null;
    lastRenderedVapSnapIdx = null;
    scheduleVap();
    const url = `/api/vap/bar?symbol=${encodeURIComponent(
      state.symbol
    )}&interval=${encodeURIComponent(state.interval)}&time=${bar.time}&bins=${compactVapBins()}&metric=${encodeURIComponent(state.volumeMetric)}`;
    try {
      const resp = await fetch(url, { cache: "no-store" });
      if (!resp.ok) throw new Error(resp.statusText || `HTTP ${resp.status}`);
      const data = await resp.json();
      if (seq !== state.selectedVapSeq || state.selectedBarTime !== bar.time) return;
      state.selectedVap = data;
      state.selectedVapLoading = false;
      scheduleVap();
    } catch (_) {
      if (seq !== state.selectedVapSeq || state.selectedBarTime !== bar.time) return;
      const local = buildLocalBarVap(bar);
      if (!local) {
        state.selectedBarTime = null;
        state.selectedVap = null;
        state.selectedVapLoading = false;
        state.selectedVapBinIdx = null;
        lastRenderedVapSnapIdx = null;
        setCrosshairHorzHidden(false);
        updateLegend(legendDefaultBar());
        scheduleVap();
        return;
      }
      state.selectedVap = local;
      state.selectedVapLoading = false;
      scheduleVap();
    }
  }

  function toggleBarVapAt(idx) {
    if (idx == null) {
      if (state.selectedBarTime != null) clearBarSelection(true);
      return;
    }
    const bar = state.bars[idx];
    if (!bar) return;
    if (state.selectedBarTime === bar.time) {
      clearBarSelection(true);
      return;
    }
    state.selectedBarTime = bar.time;
    updateLegend(bar);
    requestSelectedBarVap(bar);
  }

  function barIndexAtPoint(clientX, clientY) {
    if (!state.bars.length || state.loading) return null;
    const rect = container.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x > container.clientWidth || y > container.clientHeight) {
      return null;
    }
    const priceScaleWidth = chart.priceScale("right").width() || 0;
    const timeScaleApi = chart.timeScale();
    const timeScaleHeight =
      typeof timeScaleApi.height === "function" ? timeScaleApi.height() : 0;
    if (x > container.clientWidth - priceScaleWidth) return null;
    if (timeScaleHeight && y > container.clientHeight - timeScaleHeight) return null;

    const logical = timeScaleApi.coordinateToLogical(x);
    if (logical == null || !Number.isFinite(logical)) return null;
    const idx = Math.round(logical);
    if (idx < 0 || idx >= state.bars.length) return null;
    return idx;
  }

  // Same target resolution as the main chart's right-click note menu:
  // intraday/daily bars map to their own date, weekly/monthly bars map to
  // the latest note inside their period (future bars cap at today).
  function collectNoteTarget(idx) {
    const bar = state.bars[idx];
    if (!bar) return null;
    const barDate = localDateKey(bar.time, state.market);

    if (state.interval === "1w" || state.interval === "1mo") {
      const periodKey = notePeriodKey(barDate, state.interval);
      const metas = state.notes
        .filter((note) => notePeriodKey(note.date, state.interval) === periodKey)
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
      let targetDate = barDate;
      const today = todayDateKey(state.market);
      if (barDate > today) targetDate = today;
      if (metas.length) targetDate = metas[metas.length - 1].date;
      return {
        idx,
        barDate,
        date: targetDate,
        metas,
        meta: state.notes.find((note) => note.date === targetDate) || null,
        interval: state.interval,
      };
    }

    const metas = state.notes
      .filter((note) => note.date === barDate)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    return {
      idx,
      barDate,
      date: barDate,
      metas,
      meta: state.notes.find((note) => note.date === barDate) || null,
      interval: state.interval,
    };
  }

  // Right-click a bar to edit/delete that date's note, mirroring the main
  // chart. Only a real mouse right-click opens the menu: mobile long-press
  // already drives the crosshair inspection gesture.
  container.addEventListener("contextmenu", (event) => {
    if (typeof onNoteContextMenu !== "function") return;
    const pointerType = event.pointerType;
    const coarse =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: coarse)").matches;
    if (pointerType ? pointerType !== "mouse" : coarse) return;
    const idx = barIndexAtPoint(event.clientX, event.clientY);
    if (idx == null) return;
    const target = collectNoteTarget(idx);
    if (!target) return;
    if (onNoteContextMenu(event.clientX, event.clientY, target) === false) return;
    event.preventDefault();
  });

  function isTextEditable(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    if (typeof el.closest === "function" && el.closest(".cm-editor")) return true;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      return !["button", "submit", "checkbox", "radio", "range", "color", "file"].includes(t);
    }
    return false;
  }

  function findPocBinIndex(selVap) {
    if (!selVap || !Array.isArray(selVap.bins) || !selVap.bins.length) return -1;
    let bestIdx = -1;
    let bestVol = -Infinity;
    for (let i = 0; i < selVap.bins.length; i += 1) {
      const vol = Number(selVap.bins[i].totalVol) || 0;
      if (vol > bestVol) {
        bestVol = vol;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function stepSelectedVapBin(delta) {
    if (state.selectedBarTime == null) return false;
    const selVap = state.selectedVap;
    if (!selVap || !Array.isArray(selVap.bins) || !selVap.bins.length || !(selVap.maxBinVol > 0)) {
      return false;
    }
    const maxIdx = selVap.bins.length - 1;
    let nextIdx;
    if (state.selectedVapBinIdx != null) {
      nextIdx = Math.max(0, Math.min(maxIdx, state.selectedVapBinIdx + delta));
    } else if (lastRenderedVapSnapIdx != null) {
      nextIdx = Math.max(0, Math.min(maxIdx, lastRenderedVapSnapIdx + delta));
    } else {
      const pocIdx = findPocBinIndex(selVap);
      nextIdx = pocIdx >= 0 ? pocIdx : delta > 0 ? 0 : maxIdx;
    }
    state.selectedVapBinIdx = nextIdx;
    scheduleVap();
    return true;
  }

  function computeSelectedVapSnap(selBar, selVap, enabled, plotBottom, pad = 0) {
    if (!enabled) return null;
    if (state.selectedVapBinIdx != null) {
      const idx = state.selectedVapBinIdx;
      if (idx < 0 || idx >= selVap.bins.length) return null;
      const bin = selVap.bins[idx];
      const yMid = candleSeries.priceToCoordinate(bin.mid);
      if (yMid == null || yMid < 0 || yMid > plotBottom) return null;
      return { idx, bin, y: yMid, source: "keyboard" };
    }
    if (!lastCrosshairPoint) return null;
    const yHigh = candleSeries.priceToCoordinate(selBar.high);
    const yLow = candleSeries.priceToCoordinate(selBar.low);
    if (yHigh == null || yLow == null) return null;
    const topY = Math.min(yHigh, yLow) - pad;
    const bottomY = Math.max(yHigh, yLow) + pad;
    const pointerY = lastCrosshairPoint.y;
    if (pointerY < topY || pointerY > bottomY) return null;
    let bestIdx = -1;
    let bestDist = Infinity;
    let bestY = null;
    for (let i = 0; i < selVap.bins.length; i += 1) {
      const bin = selVap.bins[i];
      const yMid = candleSeries.priceToCoordinate(bin.mid);
      if (yMid == null || yMid < 0 || yMid > plotBottom) continue;
      const dist = Math.abs(yMid - pointerY);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
        bestY = yMid;
      }
    }
    if (bestIdx < 0 || bestY == null) return null;
    return { idx: bestIdx, bin: selVap.bins[bestIdx], y: bestY, source: "mouse" };
  }

  function drawPriceAxisLabel(ctx, { plotRight, width, y, price, height, fontSize }) {
    const axisW = Math.max(0, width - plotRight);
    if (axisW <= 0) return;
    const labelH = Math.round(fontSize * 1.8);
    const maxY = Math.max(0, height - labelH);
    const labelY = Math.max(0, Math.min(maxY, Math.round(y - labelH / 2)));
    const r = 2;
    ctx.save();
    ctx.fillStyle = "#1f2937";
    ctx.beginPath();
    ctx.moveTo(plotRight + r, labelY);
    ctx.lineTo(width, labelY);
    ctx.lineTo(width, labelY + labelH);
    ctx.lineTo(plotRight + r, labelY + labelH);
    ctx.quadraticCurveTo(plotRight, labelY + labelH, plotRight, labelY + labelH - r);
    ctx.lineTo(plotRight, labelY + r);
    ctx.quadraticCurveTo(plotRight, labelY, plotRight + r, labelY);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#f8fafc";
    ctx.font = `400 ${Math.max(13.2, fontSize)}px -apple-system, "Trebuchet MS", Roboto, Ubuntu, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(formatPrice(price), plotRight + axisW / 2, labelY + labelH / 2 + 0.5);
    ctx.restore();
  }

  function drawSelectedBarVap(ctx, opts) {
    const { width, height, plotRight, priceScaleWidth, compact, maxBarWidth, palette, selBar } = opts;
    const timeScaleApi = chart.timeScale();
    const timeScaleHeight =
      typeof timeScaleApi.height === "function" ? timeScaleApi.height() : 0;
    const plotBottom = timeScaleHeight > 0 ? height - timeScaleHeight : height;

    // 1) 壓一層半透明黑色遮罩（座標軸維持明亮可讀）
    ctx.save();
    ctx.fillStyle = "rgba(2, 6, 14, 0.64)";
    ctx.fillRect(0, 0, plotRight, plotBottom);
    ctx.restore();

    // 2) 把選取的 K 棒重畫在遮罩之上
    const selX = timeScaleApi.timeToCoordinate(selBar.time);
    const barSpacing = timeScaleApi.options().barSpacing || 6;
    if (selX != null) {
      const halfBand = Math.max(2, barSpacing * 0.5);
      ctx.fillStyle = "rgba(56, 189, 248, 0.10)";
      ctx.fillRect(selX - halfBand, 0, halfBand * 2, plotBottom);

      const yHigh = candleSeries.priceToCoordinate(selBar.high);
      const yLow = candleSeries.priceToCoordinate(selBar.low);
      const yOpen = candleSeries.priceToCoordinate(selBar.open);
      const yClose = candleSeries.priceToCoordinate(selBar.close);
      if (yHigh != null && yLow != null && yOpen != null && yClose != null) {
        const isUp = selBar.close >= selBar.open;
        const color = isUp ? palette.up : palette.down;
        let bodyW = Math.floor(barSpacing * 0.8);
        if (bodyW > 1 && bodyW % 2 === 0) bodyW -= 1;
        bodyW = Math.max(1, bodyW);
        const xCenter = Math.round(selX) + 0.5;
        const top = Math.min(yOpen, yClose);
        const bottom = Math.max(yOpen, yClose);
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(xCenter, yHigh);
        ctx.lineTo(xCenter, yLow);
        ctx.stroke();
        ctx.fillRect(
          Math.round(xCenter - bodyW / 2) - 0.5,
          top,
          bodyW,
          Math.max(1, bottom - top)
        );

        const framePadX = Math.max(3, barSpacing * 0.5);
        const frameTop = Math.min(yHigh, yLow) - 4;
        const frameBottom = Math.max(yHigh, yLow) + 4;
        ctx.strokeStyle = "rgba(56, 189, 248, 0.85)";
        ctx.lineWidth = 1.25;
        ctx.strokeRect(
          Math.round(selX - framePadX) + 0.5,
          Math.round(frameTop) + 0.5,
          Math.max(1, Math.round(framePadX * 2)),
          Math.max(1, Math.round(frameBottom - frameTop))
        );
      }
    }

    // 3) 右側繪製被選取 K 棒自己的分價量表
    const selVap = state.selectedVap;
    const hasSelectedProfile = !!(
      selVap &&
      Array.isArray(selVap.bins) &&
      selVap.bins.length &&
      selVap.maxBinVol > 0
    );
    setCrosshairHorzHidden(hasSelectedProfile);
    const panelPad = compact ? 6 : 8;
    const snapInfo = computeSelectedVapSnap(
      selBar,
      selVap,
      hasSelectedProfile,
      plotBottom,
      panelPad
    );
    lastRenderedVapSnapIdx = snapInfo ? snapInfo.idx : null;
    if (hasSelectedProfile) {
      const yTopSelected = candleSeries.priceToCoordinate(selBar.high);
      const yBotSelected = candleSeries.priceToCoordinate(selBar.low);
      if (yTopSelected != null && yBotSelected != null) {
        const panelRight = plotRight - 2;
        const innerRight = panelRight - panelPad;
        const panelLeft = innerRight - maxBarWidth - panelPad;
        const rangeTop = Math.min(yTopSelected, yBotSelected);
        const rangeBottom = Math.max(yTopSelected, yBotSelected);
        const boxTop = Math.max(0, rangeTop - panelPad);
        const boxBottom = Math.min(plotBottom, rangeBottom + panelPad);
        if (boxBottom > boxTop) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(panelLeft, boxTop, panelRight - panelLeft, boxBottom - boxTop);
          ctx.clip();
          ctx.fillStyle = "rgba(8, 12, 20, 0.86)";
          ctx.fillRect(panelLeft, boxTop, panelRight - panelLeft, boxBottom - boxTop);

          for (const bin of selVap.bins) {
            if (!(bin.totalVol > 0)) continue;
            const yTop = candleSeries.priceToCoordinate(bin.high);
            const yBot = candleSeries.priceToCoordinate(bin.low);
            if (yTop == null || yBot == null) continue;
            const topPx = Math.min(yTop, yBot);
            const barH = Math.max(1.2, Math.abs(yBot - yTop) - 1);
            const totalW = (bin.totalVol / selVap.maxBinVol) * maxBarWidth;
            if (selVap.source === "ohlc") {
              // 沒有更細的資料可拆買賣方向（整根估算），用中性色避免誤讀成全買或全賣。
              ctx.fillStyle = palette.neutralVapStrong;
              ctx.fillRect(innerRight - totalW, topPx, totalW, barH);
            } else {
              const upW = (bin.upVol / bin.totalVol) * totalW;
              const downW = totalW - upW;
              ctx.fillStyle = palette.upVapStrong;
              ctx.fillRect(innerRight - upW, topPx, upW, barH);
              ctx.fillStyle = palette.downVapStrong;
              ctx.fillRect(innerRight - totalW, topPx, downW, barH);
            }
          }

          if (snapInfo) {
            const hoverTop = candleSeries.priceToCoordinate(snapInfo.bin.high);
            const hoverBot = candleSeries.priceToCoordinate(snapInfo.bin.low);
            if (hoverTop != null && hoverBot != null) {
              const hTop = Math.min(hoverTop, hoverBot);
              const hH = Math.max(1.5, Math.abs(hoverBot - hoverTop));
              ctx.fillStyle = "rgba(226, 232, 240, 0.16)";
              ctx.fillRect(panelLeft, hTop, panelRight - panelLeft, hH);
              ctx.strokeStyle = "rgba(226, 232, 240, 0.28)";
              ctx.lineWidth = 1;
              ctx.beginPath();
              ctx.moveTo(panelLeft, Math.round(hTop) + 0.5);
              ctx.lineTo(panelRight, Math.round(hTop) + 0.5);
              ctx.moveTo(panelLeft, Math.round(hTop + hH) + 0.5);
              ctx.lineTo(panelRight, Math.round(hTop + hH) + 0.5);
              ctx.stroke();
            }
          }

          const yPoc = candleSeries.priceToCoordinate(selVap.pocPrice);
          if (yPoc != null) {
            ctx.setLineDash([4, 3]);
            ctx.strokeStyle = "#f59e0b";
            ctx.lineWidth = 1.25;
            ctx.beginPath();
            ctx.moveTo(panelLeft + 1, yPoc);
            ctx.lineTo(innerRight, yPoc);
            ctx.stroke();
            ctx.setLineDash([]);
          }
          ctx.restore();

          ctx.save();
          ctx.strokeStyle = "rgba(56, 189, 248, 0.9)";
          ctx.lineWidth = 1.5;
          ctx.strokeRect(
            Math.round(panelLeft) + 0.5,
            Math.round(boxTop) + 0.5,
            Math.max(1, Math.round(panelRight - panelLeft)),
            Math.max(1, Math.round(boxBottom - boxTop))
          );
          ctx.restore();
        }
      }
    }

    // 4) 遮罩之上補回十字線，讓選取後仍可移動查價；水平線吸附到分價量格位
    if (lastCrosshairPoint || snapInfo) {
      ctx.save();
      if (
        lastCrosshairPoint &&
        (!snapInfo || snapInfo.source !== "keyboard") &&
        lastCrosshairPoint.x >= 0 &&
        lastCrosshairPoint.x <= plotRight
      ) {
        const cx = Math.round(lastCrosshairPoint.x) + 0.5;
        ctx.strokeStyle = "rgba(56, 189, 248, 0.4)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx, 0);
        ctx.lineTo(cx, plotBottom);
        ctx.stroke();
      }
      const lineY = snapInfo ? snapInfo.y : lastCrosshairPoint ? lastCrosshairPoint.y : null;
      if (lineY != null && lineY >= 0 && lineY <= plotBottom) {
        const cy = Math.round(lineY) + 0.5;
        ctx.strokeStyle = snapInfo
          ? "rgba(56, 189, 248, 0.75)"
          : "rgba(56, 189, 248, 0.4)";
        ctx.lineWidth = snapInfo ? 1.25 : 1;
        ctx.beginPath();
        ctx.moveTo(0, cy);
        ctx.lineTo(plotRight, cy);
        ctx.stroke();
      }

      if (hasSelectedProfile) {
        let labelPrice = null;
        let labelY = lineY;
        if (snapInfo) {
          labelPrice = snapInfo.bin.mid;
          labelY = snapInfo.y;
        } else if (lastCrosshairPoint && lastCrosshairPoint.y >= 0 && lastCrosshairPoint.y <= plotBottom) {
          labelPrice = candleSeries.coordinateToPrice(lastCrosshairPoint.y);
          labelY = lastCrosshairPoint.y;
        }
        if (labelPrice != null && Number.isFinite(labelPrice) && labelY != null) {
          drawPriceAxisLabel(ctx, {
            plotRight,
            width,
            y: labelY,
            price: labelPrice,
            height: plotBottom,
            fontSize: 14.4,
          });
        }
      }
      ctx.restore();
    }

    if (readoutEl) {
      const dateText = formatTimestamp(selBar.time, state.interval, state.market);
      const readoutRight = priceScaleWidth + 8;
      readoutEl.classList.remove("hidden");
      readoutEl.classList.add("is-selected");
      readoutEl.style.right = `${readoutRight}px`;
      readoutEl.style.maxWidth = `calc(100% - ${readoutRight + 10}px)`;
      if (selVap) {
        const sourceTag = selVap.source === "ohlc" ? "（單根估算）" : "";
        let binInfo = "";
        if (snapInfo) {
          const bin = snapInfo.bin;
          const volText = formatMetricValue(
            bin.totalVol,
            (state.selectedVap && state.selectedVap.metric) || state.volumeMetric,
            state.symbol
          );
          if (selVap.source === "ohlc") {
            binInfo = ` · <span class="nc-bin-info">${volText}（單根估算）</span>`;
          } else {
            const buyPct =
              bin.totalVol > 0
                ? Math.max(0, Math.min(100, Math.round((bin.upVol / bin.totalVol) * 100)))
                : 0;
            binInfo = ` · <span class="nc-bin-info">${volText}（買 ${buyPct}%）</span>`;
          }
        }
        readoutEl.innerHTML = `
          <span class="nc-sel-label">${escapeHtml(dateText)} 分價量${sourceTag}</span>
          · <span class="nc-poc">POC ${formatPrice(selVap.pocPrice)}</span>
          · VA70% [${formatPrice(selVap.valPrice)} - ${formatPrice(selVap.vahPrice)}]${binInfo}
        `;
      } else {
        readoutEl.innerHTML = `<span class="nc-sel-label">${escapeHtml(
          dateText
        )} 分價量</span> · 計算中…`;
      }
    }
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
    const vap = computeVisibleVap(visibleBars, compactVapBins(), state.volumeMetric);
    const selBar =
      state.selectedBarTime != null ? state.barMap.get(state.selectedBarTime) : null;
    if (!vap && !selBar) {
      if (readoutEl) readoutEl.classList.add("hidden");
      return;
    }

    const priceScaleWidth = chart.priceScale("right").width() || 60;
    const plotRight = Math.max(100, width - priceScaleWidth);
    const compact = width <= 620;
    const maxBarWidth = Math.min(compact ? 110 : 170, plotRight * 0.24);

    if (vap) {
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
        vapCtx.font = `${compact ? "600 12px" : "600 13.2px"} -apple-system, sans-serif`;
        vapCtx.textAlign = "right";
        vapCtx.fillText(`POC ${formatPrice(vap.pocPrice)}`, plotRight - 8, yPoc - 5);
      }
      vapCtx.restore();
    }

    if (selBar) {
      drawSelectedBarVap(vapCtx, {
        width,
        height,
        plotRight,
        priceScaleWidth,
        compact,
        maxBarWidth,
        palette: PALETTE,
        selBar,
      });
      return;
    }

    setCrosshairHorzHidden(false);
    if (readoutEl) {
      readoutEl.classList.remove("hidden");
      readoutEl.classList.remove("is-selected");
      readoutEl.style.right = `${priceScaleWidth + 8}px`;
      readoutEl.style.maxWidth = "";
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

  function legendDefaultBar() {
    if (state.selectedBarTime != null) {
      const selected = state.barMap.get(state.selectedBarTime);
      if (selected) return selected;
    }
    return state.focusBar || state.lastBar;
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
    const moveRatio = bar.net_move_ratio != null ? bar.net_move_ratio : 1;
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
        <span>量 <b>${formatMetricValue(getBarMetricValue(bar, state.volumeMetric), state.volumeMetric, state.symbol)}</b></span>
        <span class="nc-dim">20MA ${baseVol != null ? formatMetricValue(baseVol, state.volumeMetric, state.symbol) : "--"}</span>
        <span>量比 <b>${Number(bar.vol_ratio || 0).toFixed(2)}x</b></span>
        <span class="nc-dim">幅比 ${Number(moveRatio).toFixed(2)}x</span>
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
      value: getBarMetricValue(bar, state.volumeMetric),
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
      const style = markerStyleForSignal(marker.signal);
      return {
        time: marker.time,
        position: marker.position,
        color: style.color,
        shape: style.shape,
        text: style.text,
        size: 0,
      };
    });
    candleSeries.setMarkers(styledMarkers);

    if (state.bars.length) {
      state.lastBar = state.bars[state.bars.length - 1];
      updateLegend(legendDefaultBar());
    } else {
      state.lastBar = null;
      updateLegend(null);
    }
    buildNoteStars();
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
    clearBarSelection(true);
    lastCrosshairPoint = null;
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
      state.volumeMetric = data.volume_metric === "amount" ? "amount" : "volume";
      state.bars = data.bars || [];
      if (Array.isArray(data.notes)) state.notes = data.notes;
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

  chart.timeScale().subscribeVisibleLogicalRangeChange(() => {
    scheduleVap();
    scheduleNoteStarLayout();
  });
  chart.subscribeCrosshairMove((param) => {
    const hasCrosshair = !!(param && param.time && param.point);
    const prevPoint = lastCrosshairPoint;
    const nextPoint = hasCrosshair
      ? { x: param.point.x, y: param.point.y }
      : null;
    const pointerMoved =
      !!nextPoint &&
      (!prevPoint ||
        Math.abs(nextPoint.x - prevPoint.x) > 0.5 ||
        Math.abs(nextPoint.y - prevPoint.y) > 0.5);
    if (pointerMoved && state.selectedVapBinIdx != null) {
      state.selectedVapBinIdx = null;
    }
    lastCrosshairPoint = nextPoint;
    if (state.selectedBarTime != null) scheduleVap();
    if (!hasCrosshair) {
      updateLegend(legendDefaultBar());
      return;
    }
    const bar = state.barMap.get(param.time);
    if (bar) updateLegend(bar);
  });

  // ---------------- 點擊 K 棒高亮單根分價量（手機用雙擊） ----------------
  const DOUBLE_TAP_MS = 380;
  const DOUBLE_TAP_DIST = 48;
  const TAP_MOVE_TOLERANCE = 9;
  const TAP_MAX_MS = 650;
  let chartPointerDown = null;
  let lastChartTap = null;
  const activeChartPointers = new Set();

  container.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) {
      chartPointerDown = null;
      return;
    }
    activeChartPointers.add(event.pointerId);
    if (activeChartPointers.size > 1) {
      chartPointerDown = null;
      lastChartTap = null;
      return;
    }
    chartPointerDown = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      t: performance.now(),
      pointerType:
        event.pointerType || (window.matchMedia("(pointer: coarse)").matches ? "touch" : "mouse"),
    };
  });

  function endChartPointer(event, canceled) {
    activeChartPointers.delete(event.pointerId);
    const down = chartPointerDown;
    if (!down || down.id !== event.pointerId) return;
    chartPointerDown = null;
    if (canceled) {
      lastChartTap = null;
      return;
    }
    const dist = Math.hypot(event.clientX - down.x, event.clientY - down.y);
    const elapsed = performance.now() - down.t;
    if (dist > TAP_MOVE_TOLERANCE || elapsed > TAP_MAX_MS) {
      lastChartTap = null;
      return;
    }
    if (down.pointerType === "touch") {
      const now = performance.now();
      const prev = lastChartTap;
      const isDouble =
        !!prev &&
        now - prev.t <= DOUBLE_TAP_MS &&
        Math.hypot(event.clientX - prev.x, event.clientY - prev.y) <= DOUBLE_TAP_DIST;
      if (!isDouble) {
        lastChartTap = { x: event.clientX, y: event.clientY, t: now };
        return;
      }
      lastChartTap = null;
      toggleBarVapAt(barIndexAtPoint(event.clientX, event.clientY));
      return;
    }
    toggleBarVapAt(barIndexAtPoint(event.clientX, event.clientY));
  }

  window.addEventListener("pointerup", (event) => endChartPointer(event, false));
  window.addEventListener("pointercancel", (event) => endChartPointer(event, true));

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.selectedBarTime != null) {
      clearBarSelection(true);
      return;
    }
    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.isComposing &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      !isTextEditable(document.activeElement)
    ) {
      const delta = event.key === "ArrowUp" ? 1 : -1;
      if (stepSelectedVapBin(delta)) event.preventDefault();
    }
  });

  const resizeObserver = new ResizeObserver(() => {
    chart.applyOptions({
      width: container.clientWidth,
      height: container.clientHeight,
    });
    scheduleVap();
    scheduleNoteStarLayout();
  });
  resizeObserver.observe(container);

  return {
    load,
    chart,
    getState: () => state,
    clearSelection: () => clearBarSelection(true),
    setNotes(notes) {
      state.notes = Array.isArray(notes) ? notes : [];
      buildNoteStars();
    },
    setNoteDate(dateKey) {
      state.noteDate = dateKey || "";
      refreshNoteStarCurrent();
    },
    refreshNoteStars() {
      buildNoteStars();
    },
    resize() {
      chart.applyOptions({
        width: container.clientWidth,
        height: container.clientHeight,
      });
      scheduleVap();
      scheduleNoteStarLayout();
    },
  };
}
