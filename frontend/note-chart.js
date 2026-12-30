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
  none: "無資料",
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

// ---------------- 筆記線圖加註：OHLC／成交量／日期標籤 ----------------
// 加註依「K 棒時間 + 週期」識別，欄位取自 ANNOTATION_FIELDS；正規化後依
// (time, interval) 排序、欄位依 canonical 順序，與後端正規化結果一致。
const ANNOTATION_FIELDS = ["open", "high", "low", "close", "volume", "date"];
const annotationTimeFormatters = new Map();

function normalizeBarAnnotations(list) {
  if (!Array.isArray(list)) return [];
  const byKey = new Map();
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const time = Math.round(Number(entry.time));
    const interval = String(entry.interval || "");
    if (
      !Number.isFinite(time) ||
      time <= 0 ||
      !TF_LABELS[interval] ||
      !Array.isArray(entry.fields)
    ) {
      continue;
    }
    const key = `${interval}|${time}`;
    let record = byKey.get(key);
    if (!record) {
      record = { time, interval, fieldSet: new Set() };
      byKey.set(key, record);
    }
    for (const field of entry.fields) {
      if (ANNOTATION_FIELDS.includes(field)) record.fieldSet.add(field);
    }
  }
  const out = [];
  for (const record of byKey.values()) {
    const fields = ANNOTATION_FIELDS.filter((f) => record.fieldSet.has(f));
    if (fields.length) out.push({ time: record.time, interval: record.interval, fields });
  }
  out.sort(
    (a, b) =>
      a.time - b.time || (a.interval < b.interval ? -1 : a.interval > b.interval ? 1 : 0)
  );
  return out;
}

function cloneBarAnnotations(list) {
  return normalizeBarAnnotations(list).map((entry) => ({
    time: entry.time,
    interval: entry.interval,
    fields: [...entry.fields],
  }));
}

function formatAnnotationDate(bar, interval, market) {
  const [year, month, day] = localDateKey(bar.time, market).split("-");
  const base = `${year}年${Number(month)}/${day}`;
  if (interval === "5m" || interval === "15m" || interval === "60m") {
    const tz = TZ_BY_MARKET[market] || TZ_BY_MARKET.US;
    let fmt = annotationTimeFormatters.get(tz);
    if (!fmt) {
      fmt = new Intl.DateTimeFormat("en-GB", {
        timeZone: tz,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      annotationTimeFormatters.set(tz, fmt);
    }
    return `${base} ${fmt.format(new Date(bar.time * 1000))}`;
  }
  return base;
}

// 無量能資料的 K 棒（例如指數代理量能開始前的年份）：後端給
// volume_grade "none" 與 metric_available false，不得顯示成 0 量或 1.0x。
function isMetricMissing(bar) {
  return !!bar && (bar.volume_grade === "none" || bar.metric_available === false);
}

function getBarBaseVolume(bar) {
  if (!bar || isMetricMissing(bar)) return null;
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

// 價位量能源進帳段使用打亮的量能等級色，量柱其餘部分使用同色系低透明度底色；
// 段落只表示量能等級與進帳高度，不再以當根 K 棒最終漲跌替整段染色
function volumeGradeColors(bar) {
  if (bar && bar.volume_grade === "ultra_high") {
    return { bright: "#e040fb", dim: "rgba(224, 64, 251, 0.35)" };
  }
  if (bar && bar.volume_grade === "high") {
    return { bright: "#f59e0b", dim: "rgba(245, 158, 11, 0.38)" };
  }
  if (bar && bar.volume_grade === "normal") {
    return { bright: "rgba(56, 189, 248, 0.96)", dim: "rgba(56, 189, 248, 0.38)" };
  }
  return { bright: "rgba(148, 163, 184, 0.92)", dim: "rgba(92, 107, 127, 0.3)" };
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

// 每頁載入根數；時間窗起點早於已載入範圍時以此根數往前補頁，直到涵蓋該時間窗。
const CHART_PAGE_SIZE = 1200;

// 可見時間窗正規化：{ from, to } 為起訖 K 棒時間（epoch 秒），
// fromFrac / toFrac 為可見邏輯範圍小數格位（還原主畫面縮放位置用）。
function normalizeViewWindow(win) {
  if (!win) return null;
  const from = Number(win.from);
  const to = Number(win.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from) || from <= 0) return null;
  const frac = (v) => {
    const n = Number(v);
    // 格位小數在畫面邊界貼齊資料起訖時可超過 [-1, 1]（右側／左側空白都算格數），故只夾一個防呆範圍
    return Number.isFinite(n) ? Math.max(-5000, Math.min(5000, n)) : 0;
  };
  return {
    from: Math.round(from),
    to: Math.round(to),
    fromFrac: frac(win.fromFrac),
    toFrac: frac(win.toFrac),
  };
}

export function createNoteChart({
  container,
  vapCanvas,
  annotationCanvas,
  legendEl,
  readoutEl,
  statusEl,
  starsEl,
  onNoteStarSelect,
  onNoteContextMenu,
  onAnnotationsChange,
  initialWindow,
}) {
  const vapCtx = vapCanvas.getContext("2d");
  // 加註標籤畫在專用圖層（CSS z-index 高於投資筆記圖示），重疊時標籤在圖示之上、不被蓋住；
  // 未傳入時退回 VAP 圖層，行為與舊版相同
  const annotationLayer = annotationCanvas || vapCanvas;
  const annotationCtx = annotationLayer.getContext("2d");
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
    bandSelection: null,
    barAnnotations: [],
    locked: false,
    viewWindow: normalizeViewWindow(initialWindow),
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
    // 鎖定頁面時由 setLocked 關閉（見下方）；十字線不受 handleScroll／handleScale 影響
    handleScroll: true,
    handleScale: true,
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

  // 鎖定頁面：停用拖曳平移、滾輪／雙指縮放與座標軸拖曳，畫面位置與 K 棒寬度不再被誤觸推走；
  // 程式化還原時間窗（setVisibleLogicalRange、切換週期／日期／同步）不受影響，十字線照常
  function setLocked(locked) {
    state.locked = !!locked;
    chart.applyOptions({
      handleScroll: !state.locked,
      handleScale: !state.locked,
    });
  }

  // ---------------- 價位量能源：價位帶選取、貢獻帳本與量區標註 ----------------
  // 與主看盤頁同一套手勢與標註，僅把量值來源改走筆記頁的單位與尺寸。
  let lastVapContext = null;

  // 最大單日旗標懸停狀態：游標移進旗標熱區時展開顯示該日實際貢獻金額，移開即收回
  const bandFlagHover = { rect: null, time: null, hovered: false };
  function updateBandFlagHover(point) {
    const r = bandFlagHover.rect;
    const inside = !!(
      point &&
      r &&
      state.bandSelection &&
      point.x >= r.x &&
      point.x <= r.x + r.w &&
      point.y >= r.y &&
      point.y <= r.y + r.h
    );
    if (inside === bandFlagHover.hovered) return;
    bandFlagHover.hovered = inside;
    scheduleVap();
  }

  function getVapStripMetrics(width) {
    const priceScaleWidth = chart.priceScale("right").width() || 60;
    const plotRight = Math.max(100, width - priceScaleWidth);
    const compact = width <= 620;
    const maxBarWidth = Math.min(compact ? 110 : 170, plotRight * 0.24);
    return { priceScaleWidth, plotRight, compact, maxBarWidth, stripLeft: plotRight - maxBarWidth };
  }

  function snapPriceToBinEdges(price, bins) {
    if (!bins || !bins.length || !Number.isFinite(price)) return price;
    let best = bins[0].low;
    let bestDist = Math.abs(price - best);
    for (const bin of bins) {
      const d = Math.abs(price - bin.high);
      if (d < bestDist) {
        bestDist = d;
        best = bin.high;
      }
    }
    return best;
  }

  function clearBandSelection(redraw = true) {
    if (!state.bandSelection) return;
    state.bandSelection = null;
    if (redraw) scheduleVap();
  }

  function computeBandLedger(visibleBars, vap, bandLow, bandHigh) {
    const entries = [];
    let total = 0;
    if (!vap || !vap.bins || !vap.bins.length || !(bandHigh > bandLow)) {
      return { entries, total, buyVol: 0, buyShare: 0, maxPos: -1, maxShare: 0 };
    }
    const numBins = vap.bins.length;
    const minPrice = vap.bins[0].low;
    const binSize = vap.bins[0].high - vap.bins[0].low;
    if (!(binSize > 0)) {
      return { entries, total, buyVol: 0, buyShare: 0, maxPos: -1, maxShare: 0 };
    }
    for (let pos = 0; pos < visibleBars.length; pos++) {
      const b = visibleBars[pos];
      const metricValue = getBarMetricValue(b, state.volumeMetric);
      let contrib = 0;
      if (metricValue > 0 && b.high >= bandLow && b.low <= bandHigh) {
        const startBin = Math.max(0, Math.min(numBins - 1, Math.floor((b.low - minPrice) / binSize)));
        const endBin = Math.max(0, Math.min(numBins - 1, Math.floor((b.high - minPrice) / binSize)));
        const typical = (b.high + b.low + b.close) / 3;
        let weightSum = 0;
        const weights = [];
        for (let i = startBin; i <= endBin; i++) {
          const dist = Math.abs(vap.bins[i].mid - typical);
          const span = Math.max(b.high - b.low, binSize);
          const w = Math.max(0.15, 1.0 - dist / (span + binSize));
          weights.push(w);
          weightSum += w;
        }
        if (weightSum > 0) {
          for (let idx = 0, i = startBin; i <= endBin; i++, idx++) {
            const overlap = Math.min(vap.bins[i].high, bandHigh) - Math.max(vap.bins[i].low, bandLow);
            if (overlap <= 0) continue;
            const alloc = metricValue * (weights[idx] / weightSum);
            contrib += alloc * Math.min(1, overlap / binSize);
          }
        }
      }
      if (!(contrib > 1e-9)) contrib = 0;
      entries.push({ pos, time: b.time, contrib, isUp: b.close >= b.open, volume: metricValue });
      total += contrib;
    }

    let maxPos = -1;
    let maxContrib = 0;
    let buyVol = 0;
    for (const e of entries) {
      if (e.isUp) buyVol += e.contrib;
      if (e.contrib > maxContrib) {
        maxContrib = e.contrib;
        maxPos = e.pos;
      }
    }
    return {
      entries,
      total,
      buyVol,
      buyShare: total > 0 ? buyVol / total : 0,
      maxPos,
      maxShare: total > 0 ? maxContrib / total : 0,
    };
  }

  function getVolumePaneMetrics(height) {
    const timeScaleApi = chart.timeScale();
    const timeH = typeof timeScaleApi.height === "function" ? timeScaleApi.height() : 0;
    const plotH = Math.max(0, height - timeH);
    const paneTop = plotH * 0.78;
    const y0 = volumeSeries.priceToCoordinate(0);
    const baseline = (y0 != null && Number.isFinite(y0) ? y0 : plotH) - 2;
    const topLimit = paneTop + 4;
    return { paneTop, baseline, topLimit, plotH };
  }

  // 沒有量能資料的區段在圖上直接標示：交界處畫青色虛線，區段內在量區空白處
  // 放大字「（無資料）」，讓「價格有資料、量能沒資料」一眼可見，不必 hover。
  function drawMetricMissingOverlay(ctx, width, height) {
    const bars = state.bars;
    if (!bars.length) return;
    const timeScaleApi = chart.timeScale();
    const timeH =
      typeof timeScaleApi.height === "function" ? timeScaleApi.height() : 0;
    const plotBottom = timeH > 0 ? height - timeH : height;
    const { plotRight } = getVapStripMetrics(width);
    const { paneTop, baseline } = getVolumePaneMetrics(height);
    const labelY = paneTop + Math.max(0, baseline - paneTop) * 0.45;

    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    let segStart = -1;
    for (let i = 0; i <= bars.length; i++) {
      const missing = i < bars.length && isMetricMissing(bars[i]);
      if (missing && segStart < 0) segStart = i;
      if (!missing && segStart >= 0) {
        const boundaryX =
          i < bars.length ? timeScaleApi.timeToCoordinate(bars[i].time) : null;
        const startX = timeScaleApi.timeToCoordinate(bars[segStart].time);
        const endX =
          boundaryX != null
            ? boundaryX
            : timeScaleApi.timeToCoordinate(bars[i - 1].time);
        if (startX != null && endX != null) {
          const visLeft = Math.max(0, startX);
          const visRight = Math.min(plotRight, endX);
          if (
            boundaryX != null &&
            Number.isFinite(boundaryX) &&
            boundaryX >= 0 &&
            boundaryX <= plotRight
          ) {
            ctx.save();
            ctx.strokeStyle = "rgba(45, 212, 191, 0.65)";
            ctx.lineWidth = 1.5;
            ctx.setLineDash([6, 5]);
            ctx.beginPath();
            ctx.moveTo(boundaryX, 0);
            ctx.lineTo(boundaryX, plotBottom);
            ctx.stroke();
            ctx.restore();
          }
          if (visRight - visLeft >= 110) {
            const fontPx = Math.max(
              13,
              Math.min(28, width * 0.018, (visRight - visLeft) / 5.5)
            );
            ctx.font = `600 ${fontPx}px -apple-system, sans-serif`;
            ctx.fillStyle = "rgba(45, 212, 191, 0.85)";
            ctx.fillText("（無資料）", (visLeft + visRight) / 2, labelY);
          }
        }
        segStart = -1;
      }
    }
    ctx.restore();
  }

  // 價位帶標註字級與筆記頁 POC 標籤同級（桌面 13.2px），窄螢幕收斂至 12px
  function bandLabelFontPx() {
    return container.clientWidth <= 620 || window.innerHeight <= 500 ? 12 : 13.2;
  }

  function drawBandLabelPill(ctx, text, cx, cy, placed, alignCenter = true) {
    ctx.save();
    const fontPx = bandLabelFontPx();
    ctx.font = `600 ${fontPx}px -apple-system, sans-serif`;
    const tw = ctx.measureText(text).width;
    const w = tw + 16;
    const h = fontPx + 8;
    let x = alignCenter ? cx - w / 2 : cx;
    const maxX = Math.max(4, getVapStripMetrics(container.clientWidth).plotRight - w - 4);
    x = Math.max(4, Math.min(x, maxX));
    let y = Math.max(2, cy - h / 2);
    const rect = { x, y, w, h };
    for (const r of placed) {
      if (x < r.x + r.w + 4 && x + w + 4 > r.x && y < r.y + r.h + 4 && y + h + 4 > r.y) {
        ctx.restore();
        return false;
      }
    }
    placed.push(rect);
    ctx.fillStyle = "rgba(8, 12, 20, 0.85)";
    ctx.strokeStyle = "rgba(125, 211, 252, 0.45)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") ctx.roundRect(x, y, w, h, 6);
    else ctx.rect(x, y, w, h);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#e2e8f0";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(text, x + 8, y + h / 2 + 0.5);
    ctx.restore();
    return true;
  }

  // ---------------- K 棒加註標籤：hover 候選（深灰）與已加註（亮色青框） ----------------
  // 標籤畫在專用圖層（annotationCtx，CSS z-index 高於投資筆記圖示層），與圖示重疊時標籤在上。
  // 不用核取方塊：顏色亮暗就是啟用狀態，點擊標籤切換。已加註標籤常駐顯示，
  // 候選標籤只在游標覆蓋該根 K 棒時出現（價格區給 OHLC、量區給成交量與日期），
  // 位置比照價位帶最大單日旗標：藥丸加引線連到對應價格點／量柱頂端。
  let hoverBarTime = null;
  let hoverPane = null;
  let annotationPills = [];
  let annotationPillPointer = null;

  function formatAnnotationValue(bar, field) {
    if (field === "volume") {
      if (isMetricMissing(bar)) return null;
      return formatMetricValue(
        getBarMetricValue(bar, state.volumeMetric),
        state.volumeMetric,
        state.symbol
      );
    }
    if (field === "date") return formatAnnotationDate(bar, state.interval, state.market);
    const value = bar[field];
    if (!Number.isFinite(value)) return null;
    // 指數類代號（^ 前綴，如 ^TWII、^SOX）的價格單位是「點」不是「元」
    const unit = state.symbol.startsWith("^") ? "點" : "元";
    return `${formatPrice(value)}${unit}`;
  }

  function toggleBarAnnotation(time, interval, field) {
    const byKey = new Map();
    for (const entry of state.barAnnotations) {
      byKey.set(`${entry.interval}|${entry.time}`, {
        time: entry.time,
        interval: entry.interval,
        fields: new Set(entry.fields),
      });
    }
    const key = `${interval}|${time}`;
    let record = byKey.get(key);
    if (!record) {
      record = { time, interval, fields: new Set() };
      byKey.set(key, record);
    }
    if (record.fields.has(field)) record.fields.delete(field);
    else record.fields.add(field);
    if (!record.fields.size) byKey.delete(key);
    state.barAnnotations = normalizeBarAnnotations(
      [...byKey.values()].map((entry) => ({
        time: entry.time,
        interval: entry.interval,
        fields: [...entry.fields],
      }))
    );
    scheduleVap();
    if (typeof onAnnotationsChange === "function") {
      onAnnotationsChange(cloneBarAnnotations(state.barAnnotations));
    }
  }

  // 游標是否覆蓋到 K 棒本體：價格區看蠟燭加影線（高到低的範圍），量區看量柱本身。
  // 十字線會吸附到最近的 K 棒欄位，但只停在欄位裡的空白上下方不算覆蓋到本體，
  // 候選標籤不應在那種位置出現。回傳覆蓋模式（"price"／"volume"）或 null。
  function barGlyphCovers(bar, point) {
    if (!bar || !point) return null;
    const timeScaleApi = chart.timeScale();
    const xBar = timeScaleApi.timeToCoordinate(bar.time);
    if (xBar == null) return null;
    const barSpacing =
      (timeScaleApi.options && timeScaleApi.options().barSpacing) || 8;
    if (point.x < xBar - barSpacing / 2 || point.x > xBar + barSpacing / 2) return null;
    const pane = getVolumePaneMetrics(container.clientHeight);
    if (point.y < pane.paneTop) {
      const yHigh = candleSeries.priceToCoordinate(bar.high);
      const yLow = candleSeries.priceToCoordinate(bar.low);
      if (yHigh == null || yLow == null) return null;
      const top = Math.min(yHigh, yLow) - 2;
      const bottom = Math.max(yHigh, yLow) + 2;
      return point.y >= top && point.y <= bottom ? "price" : null;
    }
    if (isMetricMissing(bar)) return null;
    const yVolTop = volumeSeries.priceToCoordinate(
      getBarMetricValue(bar, state.volumeMetric)
    );
    if (yVolTop == null) return null;
    return point.y >= yVolTop - 2 && point.y <= pane.baseline + 2 ? "volume" : null;
  }

  // hover 鎖定區：該根 K 棒所有標籤框加上觸發模式的本體範圍的包圍盒（外擴 10px）。
  // 游標從 K 棒移向標籤的途中必然先掃過隔壁 K 棒、或在上下相鄰標籤的空隙停頓，
  // 只在「正停在標籤框上」或逐框邊距帶鎖住的話，空隙一到就換根、標籤跟著跳走；
  // 包圍盒涵蓋整段進攻路線。注意只併入觸發模式的本體（價格模式不併量柱範圍、
  // 量區模式不併蠟燭範圍），否則游標移到 K 棒下方空白或量區底部時候選還會留著。
  function pointInAnnotationStickyZone(point, time, paneKind) {
    const mine = annotationPills.filter((pill) => pill.time === time);
    if (!mine.length) return false;
    let left = Infinity;
    let right = -Infinity;
    let top = Infinity;
    let bottom = -Infinity;
    const grow = (x0, y0, x1, y1) => {
      left = Math.min(left, x0);
      right = Math.max(right, x1);
      top = Math.min(top, y0);
      bottom = Math.max(bottom, y1);
    };
    for (const pill of mine) grow(pill.x, pill.y, pill.x + pill.w, pill.y + pill.h);
    const xBar = chart.timeScale().timeToCoordinate(time);
    const bar = state.barMap.get(time);
    if (bar && xBar != null) {
      const timeScaleApi = chart.timeScale();
      const barSpacing =
        (timeScaleApi.options && timeScaleApi.options().barSpacing) || 8;
      const glyphLeft = xBar - barSpacing / 2;
      const glyphRight = xBar + barSpacing / 2;
      if (paneKind === "price" || paneKind == null) {
        const yHigh = candleSeries.priceToCoordinate(bar.high);
        const yLow = candleSeries.priceToCoordinate(bar.low);
        if (yHigh != null && yLow != null) grow(glyphLeft, yHigh, glyphRight, yLow);
      }
      if (paneKind === "volume" || paneKind == null) {
        const yVolTop = volumeSeries.priceToCoordinate(
          getBarMetricValue(bar, state.volumeMetric)
        );
        if (yVolTop != null) {
          grow(
            glyphLeft,
            yVolTop,
            glyphRight,
            getVolumePaneMetrics(container.clientHeight).baseline
          );
        }
      }
    }
    return (
      point.x >= left - 10 &&
      point.x <= right + 10 &&
      point.y >= top - 10 &&
      point.y <= bottom + 10
    );
  }

  function drawAnnotationPill(ctx, text, rect, enabled) {
    ctx.save();
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") {
      ctx.roundRect(rect.x, rect.y, rect.w, rect.h, rect.h / 2);
    } else {
      ctx.rect(rect.x, rect.y, rect.w, rect.h);
    }
    ctx.fillStyle = enabled ? "rgba(8, 12, 20, 0.9)" : "rgba(55, 65, 81, 0.85)";
    ctx.fill();
    ctx.strokeStyle = enabled ? "rgba(125, 211, 252, 0.95)" : "rgba(148, 163, 184, 0.5)";
    ctx.lineWidth = enabled ? 1.2 : 1;
    ctx.stroke();
    ctx.fillStyle = enabled ? "#f0f9ff" : "#9ca3af";
    ctx.font = `600 ${bandLabelFontPx()}px -apple-system, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, rect.x + rect.w / 2, rect.y + rect.h / 2 + 0.5);
    ctx.restore();
  }

  function drawAnnotationLeader(ctx, rect, targetX, targetY, enabled) {
    const nearX = Math.max(rect.x, Math.min(targetX, rect.x + rect.w));
    const nearY = Math.max(rect.y, Math.min(targetY, rect.y + rect.h));
    if (Math.hypot(targetX - nearX, targetY - nearY) <= 6) return;
    ctx.save();
    ctx.strokeStyle = enabled ? "rgba(125, 211, 252, 0.9)" : "rgba(148, 163, 184, 0.55)";
    ctx.lineWidth = 1.2;
    if (!enabled) ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(nearX, nearY);
    ctx.lineTo(targetX, targetY);
    ctx.stroke();
    ctx.restore();
  }

  function drawBarAnnotations(ctx, width, height) {
    annotationPills = [];
    if (!state.bars.length) return;
    if (!state.barAnnotations.length && hoverBarTime == null) return;

    const timeScaleApi = chart.timeScale();
    const timeH = typeof timeScaleApi.height === "function" ? timeScaleApi.height() : 0;
    const plotBottom = timeH > 0 ? height - timeH : height;
    const { plotRight } = getVapStripMetrics(width);
    const pane = getVolumePaneMetrics(height);
    const fontPx = bandLabelFontPx();
    // 內距要留足：橢圓角會吃掉兩端空間，左右共 30px、上下各約 6.5px 才不會貼邊
    const pillH = fontPx + 13;
    const placed = [];

    ctx.save();
    ctx.font = `600 ${fontPx}px -apple-system, sans-serif`;
    const measure = (text) => ctx.measureText(text).width + 30;
    ctx.restore();

    const clampX = (x, w) =>
      Math.max(4, Math.min(x, Math.max(4, plotRight - w - 4)));
    const clampY = (y) => Math.max(2, Math.min(y, Math.max(2, plotBottom - pillH - 2)));
    const collides = (rect) =>
      placed.some(
        (other) =>
          rect.x < other.x + other.w + 4 &&
          rect.x + rect.w + 4 > other.x &&
          rect.y < other.y + pillH + 4 &&
          rect.y + pillH + 4 > other.y
      );
    // 同一根 K 棒的價格標籤整組放置：先依價格由高到低排序（畫面 y 由小到大），
    // 再逐顆往下推開互不重疊。OHLC 數值接近時理想位置幾乎重疊，逐顆放再上下找空位
    // 會把後放的「收」推到先放的「高」上面、上下順序反轉；整組排序後擠開也維持高在上、低在下。
    // 價格相同時依高、收、開、低的順序排列。
    const PRICE_FIELD_RANK = { high: 0, close: 1, open: 2, low: 3 };
    function drawPriceFields(bar, fields, annotated, xBar) {
      const entries = [];
      for (const field of fields) {
        const text = formatAnnotationValue(bar, field);
        if (text == null) continue;
        const yPrice = candleSeries.priceToCoordinate(bar[field]);
        if (yPrice == null || yPrice < -pillH || yPrice > plotBottom + pillH) continue;
        const w = measure(text);
        entries.push({
          field,
          enabled: annotated.has(field),
          text,
          w,
          x: clampX(xBar - 14 - w, w),
          yPrice,
          y: yPrice - pillH / 2,
        });
      }
      if (!entries.length) return;
      entries.sort(
        (a, b) => a.yPrice - b.yPrice || PRICE_FIELD_RANK[a.field] - PRICE_FIELD_RANK[b.field]
      );
      const step = pillH + 6;
      const maxY = Math.max(2, plotBottom - pillH - 2);
      // 向下推開：組內靠 cursor 依序不重疊，並避開先前 K 棒已放的標籤
      let cursor = -Infinity;
      for (const entry of entries) {
        let y = Math.max(entry.y, cursor);
        let guard = 0;
        while (guard++ < 12 && collides({ x: entry.x, y: clampY(y), w: entry.w, h: pillH })) {
          y += step;
        }
        entry.y = y;
        cursor = y + step;
      }
      // 整組被推過畫面下緣時由下往上收回，組內順序不變
      const last = entries[entries.length - 1];
      if (last.y > maxY) {
        last.y = maxY;
        for (let i = entries.length - 2; i >= 0; i--) {
          entries[i].y = Math.min(entries[i].y, entries[i + 1].y - step);
        }
      }
      for (const entry of entries) {
        const rect = { x: entry.x, y: clampY(entry.y), w: entry.w, h: pillH };
        placed.push(rect);
        drawAnnotationPill(ctx, entry.text, rect, entry.enabled);
        annotationPills.push({
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: rect.h,
          time: bar.time,
          interval: state.interval,
          field: entry.field,
        });
        drawAnnotationLeader(ctx, rect, xBar, entry.yPrice, entry.enabled);
      }
    }

    function drawVolumeStack(bar, items, xBar) {
      const entries = [];
      for (const item of items) {
        const text = formatAnnotationValue(bar, item.field);
        if (text == null) continue;
        entries.push({ ...item, text, w: measure(text) });
      }
      if (!entries.length) return;
      const rawTop = volumeSeries.priceToCoordinate(
        getBarMetricValue(bar, state.volumeMetric)
      );
      const barTop =
        rawTop != null && Number.isFinite(rawTop) ? rawTop : pane.baseline;
      const gap = 6;
      const totalH = entries.length * pillH + (entries.length - 1) * gap;
      const stackBottom = barTop - 10;
      const step = pillH + gap;
      let chosen = null;
      for (const dy of [0, -step, -2 * step, step, -3 * step, 2 * step]) {
        const rects = entries.map((entry, index) => ({
          x: clampX(xBar - entry.w / 2, entry.w),
          y: clampY(stackBottom - totalH + dy + index * step),
          w: entry.w,
          h: pillH,
        }));
        if (!rects.some((rect) => collides(rect))) {
          chosen = rects;
          break;
        }
        if (!chosen) chosen = rects;
      }
      // 虛線直拉到 K 棒：由 K 棒低點垂直拉到量柱頂端，先畫線、標籤再壓在線上，
      // 量柱離 K 棒遠或上方標籤多時也對得起來是哪根 K 棒的量柱
      const yLow = candleSeries.priceToCoordinate(bar.low);
      const anyEnabled = entries.some((entry) => entry.enabled);
      if (yLow != null && barTop > yLow) {
        ctx.save();
        ctx.strokeStyle = anyEnabled
          ? "rgba(125, 211, 252, 0.75)"
          : "rgba(148, 163, 184, 0.55)";
        ctx.lineWidth = 1.2;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(xBar, yLow);
        ctx.lineTo(xBar, barTop);
        ctx.stroke();
        ctx.restore();
      }
      entries.forEach((entry, index) => {
        const rect = chosen[index];
        drawAnnotationPill(ctx, entry.text, rect, entry.enabled);
        placed.push(rect);
        annotationPills.push({
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: rect.h,
          time: bar.time,
          interval: state.interval,
          field: entry.field,
        });
      });
      if (yLow == null) {
        const last = entries[entries.length - 1];
        drawAnnotationLeader(ctx, chosen[chosen.length - 1], xBar, barTop, last.enabled);
      }
    }

    const annotatedByTime = new Map();
    for (const entry of state.barAnnotations) {
      if (entry.interval !== state.interval) continue;
      annotatedByTime.set(entry.time, new Set(entry.fields));
    }
    const hoverBar = hoverBarTime != null ? state.barMap.get(hoverBarTime) : null;
    // 候選模式由觸發時的覆蓋模式決定（hoverPane），不隨游標 y 即時切換，
    // 避免在走廊內移動時候選集在 OHLC 與成交量／日期之間跳換
    const hoverInPrice = !!(hoverBar && hoverPane === "price");
    const hoverInVolume = !!(hoverBar && hoverPane === "volume");

    const times = new Set(annotatedByTime.keys());
    if (hoverBar && (hoverInPrice || hoverInVolume)) times.add(hoverBar.time);
    for (const time of [...times].sort((a, b) => a - b)) {
      const bar = state.barMap.get(time);
      if (!bar) continue;
      const xBar = timeScaleApi.timeToCoordinate(time);
      // 可見範圍外的加註整根不畫（藥丸也不夾回畫面邊緣顯示）：範圍外的價格／
      // 日期標籤只是雜訊，要看就把可見範圍拉大到涵蓋該根 K 棒，標籤自然出現。
      if (xBar == null || xBar < 0 || xBar > plotRight) continue;
      const annotated = annotatedByTime.get(time) || new Set();
      const isHover = !!hoverBar && hoverBar.time === time;
      const priceFields = ["open", "high", "low", "close"].filter(
        (field) => annotated.has(field) || (isHover && hoverInPrice)
      );
      if (priceFields.length) drawPriceFields(bar, priceFields, annotated, xBar);
      const stack = [];
      if (annotated.has("volume") || (isHover && hoverInVolume)) {
        stack.push({ field: "volume", enabled: annotated.has("volume") });
      }
      if (annotated.has("date") || (isHover && hoverInVolume)) {
        stack.push({ field: "date", enabled: annotated.has("date") });
      }
      if (stack.length) drawVolumeStack(bar, stack, xBar);
    }
  }

  function drawBandPriceHighlight(ctx, band, plotRight) {
    const yTopRaw = candleSeries.priceToCoordinate(band.high);
    const yBotRaw = candleSeries.priceToCoordinate(band.low);
    if (yTopRaw == null && yBotRaw == null) return;
    const { plotH, paneTop } = getVolumePaneMetrics(container.clientHeight);
    const yTop = yTopRaw == null ? 0 : Math.max(0, Math.min(plotH, yTopRaw));
    const yBot = yBotRaw == null ? plotH : Math.max(0, Math.min(plotH, yBotRaw));
    ctx.save();
    ctx.fillStyle = "rgba(56, 189, 248, 0.08)";
    ctx.fillRect(0, yTop, plotRight, Math.max(0, yBot - yTop));
    ctx.strokeStyle = "rgba(56, 189, 248, 0.9)";
    ctx.lineWidth = 1.5;
    for (const y of [yTop, yBot]) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotRight, y);
      ctx.stroke();
      ctx.fillStyle = "#38bdf8";
      ctx.beginPath();
      if (typeof ctx.roundRect === "function") ctx.roundRect(plotRight - 17, y - 2.5, 14, 5, 2.5);
      else ctx.rect(plotRight - 17, y - 2.5, 14, 5);
      ctx.fill();
    }
    const fontPx = bandLabelFontPx();
    ctx.font = `600 ${fontPx}px -apple-system, sans-serif`;
    ctx.fillStyle = "#7dd3fc";
    ctx.textAlign = "right";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(
      formatPrice(band.high),
      plotRight - 8,
      yTop < fontPx + 4 ? yTop + fontPx + 2 : yTop - 6
    );
    ctx.fillText(
      formatPrice(band.low),
      plotRight - 8,
      yBot > plotH - 10 ? yBot - 6 : yBot + fontPx + 2
    );
    ctx.restore();
  }

  // 總量與買盤標籤：直接標在選取價位帶下緣下方、靠右端（價位帶範圍本身已在右側標價，不再另寫一行）。
  // 買盤佔比與絕對量並列，跨價位帶比較買盤絕對值時不必心算；
  // 絕對量以顯示的整數百分比乘總量計算。
  // 必須在進帳量柱與進帳日 K 棒重畫（drawBandVolumeOverlay）之後才畫，否則標籤會被重畫的 K 棒蓋住。
  function drawBandTotalLabel(ctx, band, plotRight, total, buyShare) {
    if (total == null || !Number.isFinite(total)) return;
    const yBotRaw = candleSeries.priceToCoordinate(band.low);
    if (yBotRaw == null) return;
    const { plotH, paneTop } = getVolumePaneMetrics(container.clientHeight);
    const yBot = Math.max(0, Math.min(plotH, yBotRaw));
    ctx.save();
    const fontPx = bandLabelFontPx();
    ctx.font = `600 ${fontPx}px -apple-system, sans-serif`;
    const buyPct =
      total > 0 && buyShare != null && Number.isFinite(buyShare)
        ? Math.max(0, Math.min(100, Math.round(buyShare * 100)))
        : null;
    const totalText = formatMetricValue(total, state.volumeMetric, state.symbol);
    const label =
      buyPct == null
        ? `總量 ${totalText}`
        : `總量 ${totalText}（買 ${buyPct}%，${formatMetricValue(total * (buyPct / 100), state.volumeMetric, state.symbol)}）`;
    const tw = ctx.measureText(label).width;
    const w = tw + 16;
    const h = fontPx + 8;
    const x = Math.max(4, plotRight - w - 8);
    let y = yBot + fontPx + 8;
    if (y + h > paneTop - 2) y = Math.max(2, yBot - h - 4);
    ctx.fillStyle = "rgba(8, 12, 20, 0.85)";
    ctx.strokeStyle = "rgba(125, 211, 252, 0.45)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") ctx.roundRect(x, y, w, h, 6);
    else ctx.rect(x, y, w, h);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#e2e8f0";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(label, x + 8, y + h / 2 + 0.5);
    ctx.restore();
  }

  function drawBandVolumeOverlay(ctx, opts) {
    const { ledger, visibleBars, height, plotRight, palette } = opts;
    const pane = getVolumePaneMetrics(height);
    const timeScaleApi = chart.timeScale();
    const xs = [];
    for (const bar of visibleBars) {
      const x = timeScaleApi.timeToCoordinate(bar.time);
      xs.push(x != null && Number.isFinite(x) ? x : null);
    }
    let spacing = 8;
    for (let i = 1; i < xs.length; i++) {
      if (xs[i] != null && xs[i - 1] != null && xs[i] > xs[i - 1]) {
        spacing = xs[i] - xs[i - 1];
        break;
      }
    }
    const fallbackSpacing = (timeScaleApi.options && timeScaleApi.options().barSpacing) || spacing;
    if (!(spacing > 0)) spacing = fallbackSpacing || 8;
    const bodyW = Math.max(1, spacing * 0.65);
    // 進帳段直接以估算高度畫到量柱本體的對應位置，不再設高度上限：
    // 段落以量能等級色亮暗兩階呈現，進帳比例由亮暗界線表達，畫滿整根即代表
    // 估算進帳接近該日全量，強制缺一截反而像繪圖誤差
    const segTopY = (contrib) => volumeSeries.priceToCoordinate(contrib);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, pane.paneTop, plotRight, Math.max(0, pane.baseline - pane.paneTop + 4));
    ctx.clip();

    // 非進帳量柱由主圖遮罩壓暗；進帳量柱整根以同色系低透明度底色重畫，再由底部疊上打亮的量能等級色進帳段
    for (let i = 0; i < ledger.entries.length; i++) {
      const e = ledger.entries[i];
      const x = xs[i];
      if (x == null) continue;
      const yBarTop = volumeSeries.priceToCoordinate(e.volume);
      if (e.contrib > 0) {
        const ySegTop = segTopY(e.contrib);
        if (ySegTop == null) continue;
        const grade = volumeGradeColors(visibleBars[i]);
        if (yBarTop != null && visibleBars[i]) {
          ctx.fillStyle = grade.dim;
          ctx.fillRect(x - bodyW / 2, yBarTop, bodyW, Math.max(1, pane.baseline - yBarTop));
        }
        ctx.fillStyle = grade.bright;
        ctx.fillRect(x - bodyW / 2, ySegTop, bodyW, Math.max(1, pane.baseline - ySegTop));
      }
    }

    // 虛線框：連續進帳組合併，K 棒過窄省略
    if (ledger.entries.length && bodyW >= 5) {
      ctx.strokeStyle = "rgba(125, 211, 252, 0.95)";
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 3]);
      let runStart = -1;
      const flushRun = (runEnd) => {
        if (runStart === -1 || runEnd < runStart) return;
        const xL = xs[runStart];
        const xR = xs[runEnd];
        if (xL == null || xR == null) return;
        let yMin = Infinity;
        for (let i = runStart; i <= runEnd; i++) {
          const yT = segTopY(ledger.entries[i].contrib);
          if (yT != null && yT < yMin) yMin = yT;
        }
        if (!Number.isFinite(yMin)) return;
        ctx.strokeRect(xL - bodyW / 2 - 2, yMin - 2, xR - xL + bodyW + 4, pane.baseline - yMin + 4);
      };
      for (let i = 0; i < ledger.entries.length; i++) {
        if (ledger.entries[i].contrib > 0) {
          if (runStart === -1) runStart = i;
        } else {
          flushRun(i - 1);
          runStart = -1;
        }
      }
      flushRun(ledger.entries.length - 1);
      ctx.setLineDash([]);
    }

    // 標註：只剩最大單日旗標；首次進帳與存錢日數不再標文字，改由進帳虛線框本身表示。
    if (ledger.total > 0) {
      const placed = [];
      if (ledger.maxPos !== -1 && xs[ledger.maxPos] != null) {
        const me = ledger.entries[ledger.maxPos];
        const segTopYValue = segTopY(me.contrib);
        const barTopY =
          segTopYValue != null && Number.isFinite(segTopYValue)
            ? segTopYValue
            : pane.baseline;
        let flagRect = null;
        const shareText = `⛳️${Math.round(ledger.maxShare * 100)}%`;
        const isFlagHovered =
          bandFlagHover.hovered && bandFlagHover.time === me.time;
        const flagLabel = isFlagHovered
          ? `${shareText} · ${formatMetricValue(me.contrib, state.volumeMetric, state.symbol)}`
          : shareText;
        // 旗標橫向錯位到量柱旁邊（預設靠右、靠右緣放不下改靠左），避免藥丸居中壓住該量柱頂端；
        // 仍在量區頂端列，虛線改連柱頂到藥丸下緣最近角
        const flagBarX = xs[me.pos];
        ctx.save();
        ctx.font = `600 ${bandLabelFontPx()}px -apple-system, sans-serif`;
        const flagW = ctx.measureText(flagLabel).width + 16;
        ctx.restore();
        const flagOffset = flagW / 2 + bodyW / 2 + 10;
        let flagCx = flagBarX + flagOffset;
        if (flagCx + flagW / 2 > plotRight - 4) {
          flagCx = flagBarX - flagOffset;
        }
        if (drawBandLabelPill(ctx, flagLabel, flagCx, pane.paneTop + 13, placed)) {
          flagRect = placed[placed.length - 1];
          bandFlagHover.rect = { ...flagRect };
          bandFlagHover.time = me.time;
        } else {
          bandFlagHover.rect = null;
          bandFlagHover.time = null;
          bandFlagHover.hovered = false;
        }
        if (flagRect) {
          const yEnd = flagRect.y + flagRect.h;
          const anchorX = Math.max(
            flagRect.x,
            Math.min(flagBarX, flagRect.x + flagRect.w)
          );
          if (Math.hypot(anchorX - flagBarX, barTopY - yEnd) > 6) {
            ctx.save();
            ctx.strokeStyle = "rgba(248, 250, 252, 0.9)";
            ctx.lineWidth = 1.2;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(flagBarX, barTopY);
            ctx.lineTo(anchorX, yEnd);
            ctx.stroke();
            ctx.restore();
          }
        }
      }
    }

    ctx.restore();

    // 進帳日 K 棒重畫在遮罩之上，保留 K 棒本身的漲跌色；量區進帳段改用量能等級色，不再跟隨當日漲跌
    if (ledger.total > 0) {
      let candleBodyW = Math.floor(spacing * 0.8);
      if (candleBodyW > 1 && candleBodyW % 2 === 0) candleBodyW -= 1;
      candleBodyW = Math.max(1, candleBodyW);
      ctx.save();
      for (let i = 0; i < ledger.entries.length; i++) {
        const e = ledger.entries[i];
        if (!(e.contrib > 0)) continue;
        const x = xs[i];
        const bar = visibleBars[i];
        if (x == null || !bar) continue;
        const yHigh = candleSeries.priceToCoordinate(bar.high);
        const yLow = candleSeries.priceToCoordinate(bar.low);
        const yOpen = candleSeries.priceToCoordinate(bar.open);
        const yClose = candleSeries.priceToCoordinate(bar.close);
        if (yHigh == null || yLow == null || yOpen == null || yClose == null) continue;
        const color = e.isUp ? palette.up : palette.down;
        const xCenter = Math.round(x) + 0.5;
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(xCenter, yHigh);
        ctx.lineTo(xCenter, yLow);
        ctx.stroke();
        ctx.fillRect(
          Math.round(xCenter - candleBodyW / 2) - 0.5,
          Math.min(yOpen, yClose),
          candleBodyW,
          Math.max(1, Math.abs(yClose - yOpen))
        );
      }
      ctx.restore();
    }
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
    state.bandSelection = null;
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

  // 方向鍵左右：可見範圍逐根平移（寬度不變），← 往過去一格、→ 往未來一格；
  // 鎖定頁面時一併停用，與拖曳／縮放手勢的鎖定範圍一致
  function shiftVisibleRangeByOne(delta) {
    if (state.locked) return false;
    const range = chart.timeScale().getVisibleLogicalRange();
    if (!range) return false;
    chart.timeScale().setVisibleLogicalRange({
      from: range.from + delta,
      to: range.to + delta,
    });
    return true;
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

  // 覆蓋層 canvas 與容器同尺寸：需要時重設像素尺寸，並清掉上一幀內容
  function prepareOverlayCanvas(canvas, ctx, width, height, dpr) {
    if (
      canvas.width !== Math.floor(width * dpr) ||
      canvas.height !== Math.floor(height * dpr)
    ) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
  }

  function drawVap() {
    const dpr = window.devicePixelRatio || 1;
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (!width || !height) return;
    prepareOverlayCanvas(vapCanvas, vapCtx, width, height, dpr);
    if (annotationLayer !== vapCanvas) {
      prepareOverlayCanvas(annotationLayer, annotationCtx, width, height, dpr);
    }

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
    // 無資料標示先畫，之後就算可視區間全落在無量能段也不會漏標
    drawMetricMissingOverlay(vapCtx, width, height);
    const vap = computeVisibleVap(visibleBars, compactVapBins(), state.volumeMetric);
    const selBar =
      state.selectedBarTime != null ? state.barMap.get(state.selectedBarTime) : null;
    if (!vap && !selBar) {
      if (readoutEl) readoutEl.classList.add("hidden");
      drawBarAnnotations(annotationCtx, width, height);
      return;
    }

    const { priceScaleWidth, plotRight, compact, maxBarWidth, stripLeft } =
      getVapStripMetrics(width);
    const bandLedger =
      state.bandSelection && vap
        ? computeBandLedger(visibleBars, vap, state.bandSelection.low, state.bandSelection.high)
        : null;
    lastVapContext = {
      vap,
      fromIdx,
      toIdx,
      width,
      height,
      plotRight,
      maxBarWidth,
      compactVap: compact,
      stripLeft,
    };

    // 價位帶模式：先比照單根分價量選取壓一層半透明黑遮罩，VAP、價位帶標示與進帳量柱隨後逐一重畫在遮罩之上（座標軸不受影響）
    if (bandLedger && state.bandSelection && !selBar) {
      const timeScaleApi = chart.timeScale();
      const timeScaleHeight = typeof timeScaleApi.height === "function" ? timeScaleApi.height() : 0;
      const plotBottom = timeScaleHeight > 0 ? height - timeScaleHeight : height;
      vapCtx.save();
      vapCtx.fillStyle = "rgba(2, 6, 14, 0.64)";
      vapCtx.fillRect(0, 0, plotRight, plotBottom);
      vapCtx.restore();
    }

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
        if (bandLedger && state.bandSelection) {
          const inBand =
            bin.high > state.bandSelection.low && bin.low < state.bandSelection.high;
          vapCtx.globalAlpha = inBand ? 1 : 0.35;
        } else {
          vapCtx.globalAlpha = 1;
        }

        vapCtx.fillStyle = PALETTE.upVap;
        vapCtx.fillRect(plotRight - upW, topPx, upW, barH);
        vapCtx.fillStyle = PALETTE.downVap;
        vapCtx.fillRect(plotRight - totalW, topPx, totalW - upW, barH);
      }

      vapCtx.globalAlpha = 1;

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

    if (bandLedger && state.bandSelection) {
      drawBandPriceHighlight(vapCtx, state.bandSelection, plotRight);
      drawBandVolumeOverlay(vapCtx, {
        ledger: bandLedger,
        visibleBars,
        height,
        plotRight,
        palette: PALETTE,
      });
      // 總量標籤最後畫，避免被進帳日 K 棒重畫蓋住（重畫在 drawBandVolumeOverlay 末段）
      drawBandTotalLabel(vapCtx, state.bandSelection, plotRight, bandLedger.total, bandLedger.buyShare);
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
      drawBarAnnotations(annotationCtx, width, height);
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
    // 加註標籤畫在專用圖層（z-index 高於投資筆記圖示），壓在 VAP、價位帶、進帳 K 棒與
    // 投資筆記圖示之上（比照總量標籤的順序教訓）；快照合成依 z-index 排序，結果不變
    drawBarAnnotations(annotationCtx, width, height);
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
        ${isMetricMissing(bar)
          ? `<span>量 <b>無資料</b></span><span class="nc-dim">20MA --</span><span>量比 <b>無資料</b></span>`
          : `<span>量 <b>${formatMetricValue(getBarMetricValue(bar, state.volumeMetric), state.volumeMetric, state.symbol)}</b></span>
        <span class="nc-dim">20MA ${baseVol != null ? formatMetricValue(baseVol, state.volumeMetric, state.symbol) : "--"}</span>
        <span>量比 <b>${Number(bar.vol_ratio || 0).toFixed(2)}x</b></span>`}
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

  function barIndexAtOrAfter(time) {
    let lo = 0;
    let hi = state.bars.length - 1;
    let ans = state.bars.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (state.bars[mid].time >= time) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans;
  }

  function barIndexAtOrBefore(time) {
    let lo = 0;
    let hi = state.bars.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (state.bars[mid].time <= time) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  // 目前畫面的可見時間窗（切週期或同步重新載入後沿用同一段時間）。
  function captureVisibleWindow() {
    if (!state.bars.length) return null;
    const logical = chart.timeScale().getVisibleLogicalRange();
    if (!logical || !(logical.to > logical.from)) return null;
    const fromIdx = Math.max(0, Math.min(state.bars.length - 1, Math.floor(logical.from)));
    const toIdx = Math.max(0, Math.min(state.bars.length - 1, Math.ceil(logical.to)));
    if (toIdx <= fromIdx) return null;
    return normalizeViewWindow({
      from: state.bars[fromIdx].time,
      to: state.bars[toIdx].time,
      fromFrac: logical.from - fromIdx,
      toFrac: logical.to - toIdx,
    });
  }

  function setVisibleRangeForDate(requestedWindow) {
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

    // 有指定時間窗（主畫面帶來的可見範圍，或切週期時沿用的目前畫面）時，
    // 先還原成同一段可見時間；套用後記下實際起訖 K 棒，供下次切週期沿用。
    let appliedWindow = false;
    const win = normalizeViewWindow(requestedWindow);
    if (win) {
      const fromIdx = barIndexAtOrAfter(win.from);
      const toIdx = barIndexAtOrBefore(win.to);
      if (toIdx > fromIdx) {
        chart.timeScale().setVisibleLogicalRange({
          from: fromIdx + win.fromFrac,
          to: toIdx + win.toFrac,
        });
        state.viewWindow = {
          from: state.bars[fromIdx].time,
          to: state.bars[toIdx].time,
          fromFrac: win.fromFrac,
          toFrac: win.toFrac,
        };
        appliedWindow = true;
      }
    }
    if (!appliedWindow) {
      const span = state.interval === "1w" || state.interval === "1mo" ? 90 : 130;
      const from = Math.max(0, targetIdx - span);
      const to = Math.min(total + 4, targetIdx + (targetIdx >= total - 1 ? 5 : 12));
      chart.timeScale().setVisibleLogicalRange({ from, to });
      const fromIdx = Math.max(0, Math.min(total - 1, Math.ceil(from)));
      const toIdx = Math.max(fromIdx, Math.min(total - 1, Math.floor(to)));
      state.viewWindow =
        toIdx > fromIdx
          ? { from: state.bars[fromIdx].time, to: state.bars[toIdx].time, fromFrac: 0, toFrac: 0 }
          : null;
    }
    state.focusBar = state.bars[targetIdx] || state.lastBar;
    updateLegend(state.focusBar);
  }

  // ---------------- 跳到指定日期區間（筆記內文的時間區間連結） ----------------
  // 日期鍵是定寬 YYYY-MM-DD，字串比較即時間先後；以交易市場當地日期對應 K 棒，
  // 區間起點早於已載入範圍時先往前補頁（每頁 CHART_PAGE_SIZE 根、最多 20 頁），
  // 補不到就停在最早可用的 K 棒並在回傳值標明實際涵蓋的日期，讓呼叫端提示。
  function barDateKeyAt(idx) {
    return localDateKey(state.bars[idx].time, state.market);
  }

  function firstBarIndexOnOrAfterDate(dateKey) {
    let lo = 0;
    let hi = state.bars.length - 1;
    let ans = state.bars.length;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (barDateKeyAt(mid) >= dateKey) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans;
  }

  function lastBarIndexOnOrBeforeDate(dateKey) {
    let lo = 0;
    let hi = state.bars.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (barDateKeyAt(mid) <= dateKey) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function chartRangeDayNumber(dateKey) {
    const [year, month, day] = String(dateKey || "").split("-").map(Number);
    return Date.UTC(year, month - 1, day) / 86400000;
  }

  function getBarDateRange() {
    if (!state.bars.length) return null;
    return {
      fromDate: barDateKeyAt(0),
      toDate: barDateKeyAt(state.bars.length - 1),
    };
  }

  async function jumpToDateRange(fromDate, toDate) {
    const fromKey = String(fromDate || "");
    const toKey = String(toDate || "");
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(fromKey) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(toKey) ||
      fromKey > toKey
    ) {
      return { ok: false, reason: "invalid" };
    }
    if (state.loading) return { ok: false, reason: "loading" };
    if (!state.bars.length || !state.symbol) {
      return { ok: false, reason: "no-data", range: getBarDateRange() };
    }
    const symbol = state.symbol;
    const interval = state.interval;
    const jumpSeq = ++state.seq;

    let pages = 0;
    while (pages < 20 && state.bars.length && barDateKeyAt(0) > fromKey) {
      const before = state.bars[0].time;
      let olderData;
      try {
        olderData = await fetchBarsJson(symbol, interval, before);
      } catch (_) {
        break;
      }
      if (jumpSeq !== state.seq || state.symbol !== symbol || state.interval !== interval) {
        return { ok: false, reason: "stale" };
      }
      const olderBars = (olderData.bars || []).filter((b) => b.time < before);
      if (!olderBars.length) break;
      state.bars = [...olderBars, ...state.bars];
      state.markers = [...(olderData.vpa_markers || []), ...state.markers].sort(
        (a, b) => a.time - b.time
      );
      pages += 1;
      if (olderBars.length < CHART_PAGE_SIZE) break;
    }
    if (!state.bars.length) return { ok: false, reason: "no-data", range: null };
    state.barMap = new Map(state.bars.map((bar) => [bar.time, bar]));
    applySeriesData();

    let fromIdx = firstBarIndexOnOrAfterDate(fromKey);
    let toIdx = lastBarIndexOnOrBeforeDate(toKey);
    const loadedRange = getBarDateRange();
    if (fromIdx >= state.bars.length || toIdx < 0) {
      return { ok: false, reason: "no-data", range: loadedRange };
    }
    if (toIdx < fromIdx) {
      // 區間內沒有交易日（例如只框到週末）：停在離區間中點最近的一根 K 棒
      const midDay = (chartRangeDayNumber(fromKey) + chartRangeDayNumber(toKey)) / 2;
      const prevDist = Math.abs(chartRangeDayNumber(barDateKeyAt(toIdx)) - midDay);
      const nextDist = Math.abs(chartRangeDayNumber(barDateKeyAt(fromIdx)) - midDay);
      const nearest = nextDist < prevDist ? fromIdx : toIdx;
      fromIdx = toIdx = nearest;
    }

    // 可見範圍：區間貼齊畫面寬度，邏輯範圍的兩端直接用窗口首尾 K 棒的索引——
    // lightweight-charts 的可見邏輯範圍含兩端 K 棒本身，右端再加一會多露一根完整的；
    // 根數太少時補上下文，避免一兩根蠟燭被拉到佔滿畫面
    let winFrom = fromIdx;
    let winTo = toIdx;
    if (winTo - winFrom + 1 < 10) {
      const need = 10 - (winTo - winFrom + 1);
      winFrom -= Math.ceil(need / 2);
      winTo += Math.floor(need / 2);
      if (winFrom < 0) {
        winTo -= winFrom;
        winFrom = 0;
      }
      if (winTo >= state.bars.length) {
        winFrom -= winTo - (state.bars.length - 1);
        winTo = state.bars.length - 1;
        winFrom = Math.max(0, winFrom);
      }
    }
    const visFrom = winFrom;
    const visTo = winTo;
    state.viewWindow = {
      from: state.bars[fromIdx].time,
      to: state.bars[toIdx].time,
      fromFrac: visFrom - fromIdx,
      toFrac: visTo - toIdx,
    };
    clearBarSelection(false);
    clearBandSelection(false);
    chart.timeScale().setVisibleLogicalRange({ from: visFrom, to: visTo });
    state.focusBar = state.bars[toIdx];
    updateLegend(state.focusBar);
    scheduleVap();
    return {
      ok: true,
      fromDate: barDateKeyAt(fromIdx),
      toDate: barDateKeyAt(toIdx),
      range: loadedRange,
    };
  }

  async function fetchBarsJson(requestSymbol, requestInterval, before) {
    const beforePart = before != null ? `&before=${before}` : "";
    const url = `/api/bars?symbol=${encodeURIComponent(
      requestSymbol
    )}&interval=${encodeURIComponent(requestInterval)}&limit=${CHART_PAGE_SIZE}${beforePart}`;
    const resp = await fetch(url, { cache: "no-store" });
    if (!resp.ok) {
      let detail = resp.statusText;
      try {
        const body = await resp.json();
        detail = body.detail || detail;
      } catch (_) {}
      throw new Error(detail);
    }
    return resp.json();
  }

  async function load(symbol, interval = "1d", noteDate = "") {
    const seq = ++state.seq;
    // 要還原的時間窗：優先目前畫面（切週期／同步時保留分析位置），
    // 其次是上次套用的時間窗（首次載入時即主畫面帶來並寫入 state.viewWindow 的可見範圍）。
    // 切換週期時舊週期的小數格位沒有意義，歸零只保留起訖時間。
    const intervalChanged = interval !== state.interval;
    let requestedWindow = normalizeViewWindow(captureVisibleWindow()) || normalizeViewWindow(state.viewWindow);
    if (requestedWindow && intervalChanged && state.bars.length) {
      requestedWindow = { ...requestedWindow, fromFrac: 0, toFrac: 0 };
    }
    clearBarSelection(true);
    clearBandSelection(false);
    lastCrosshairPoint = null;
    hoverBarTime = null;
    hoverPane = null;
    annotationPills = [];
    state.interval = interval;
    state.noteDate = noteDate;
    state.loading = true;
    if (statusEl) {
      statusEl.classList.remove("hidden");
      statusEl.textContent = `載入 ${symbol} ${TF_LABELS[interval] || interval}…`;
    }
    try {
      const data = await fetchBarsJson(symbol, interval, null);
      if (seq !== state.seq) return;
      state.symbol = data.symbol || symbol;
      state.name = data.name || "";
      state.market = data.market || state.market;
      state.volumeMetric = data.volume_metric === "amount" ? "amount" : "volume";
      state.bars = data.bars || [];
      if (Array.isArray(data.notes)) state.notes = data.notes;
      state.markers = data.vpa_markers || [];

      // 時間窗起點早於已載入的最早 K 棒時往前補頁（最多 6 頁）直到涵蓋，
      // 補不到（已是最早資料）就停在最早可用範圍，由套用時間窗時夾擠處理。
      if (requestedWindow && state.bars.length && requestedWindow.from < state.bars[0].time) {
        let pages = 0;
        while (pages < 6 && state.bars.length && state.bars[0].time > requestedWindow.from) {
          const before = state.bars[0].time;
          let olderData;
          try {
            olderData = await fetchBarsJson(state.symbol, interval, before);
          } catch (_) {
            break;
          }
          if (seq !== state.seq) return;
          const olderBars = (olderData.bars || []).filter((b) => b.time < before);
          if (!olderBars.length) break;
          state.bars = [...olderBars, ...state.bars];
          state.markers = [...(olderData.vpa_markers || []), ...state.markers].sort(
            (a, b) => a.time - b.time
          );
          pages += 1;
          if (olderBars.length < CHART_PAGE_SIZE) break;
        }
      }

      state.barMap = new Map(state.bars.map((bar) => [bar.time, bar]));
      chart.applyOptions({
        timeScale: {
          timeVisible: interval === "5m" || interval === "15m" || interval === "60m",
        },
      });
      applySeriesData();
      setVisibleRangeForDate(requestedWindow);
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
    const crosshairPresenceChanged = !!prevPoint !== !!nextPoint;
    if (pointerMoved && state.selectedVapBinIdx != null) {
      state.selectedVapBinIdx = null;
    }
    lastCrosshairPoint = nextPoint;
    // 候選標籤只在游標覆蓋到 K 棒本體時出現（價格區看蠟燭與影線、量區看量柱）；
    // 已覆蓋過本體、且游標還在「本體到標籤」的鎖定走廊內時保持，不因途中掃過
    // 隔壁 K 棒或標籤空隙換根；離開走廊且未覆蓋任何本體時候選消失。
    const candidateBar =
      param && param.time ? state.barMap.get(param.time) || null : null;
    let nextHoverTime = null;
    let nextHoverPane = null;
    if (
      nextPoint &&
      hoverBarTime != null &&
      pointInAnnotationStickyZone(nextPoint, hoverBarTime, hoverPane)
    ) {
      nextHoverTime = hoverBarTime;
      nextHoverPane = hoverPane;
    } else if (candidateBar && nextPoint) {
      const covers = barGlyphCovers(candidateBar, nextPoint);
      if (covers) {
        nextHoverTime = candidateBar.time;
        nextHoverPane = covers;
      }
    }
    hoverBarTime = nextHoverTime;
    hoverPane = nextHoverPane;
    updateBandFlagHover(nextPoint);
    if (pointerMoved || crosshairPresenceChanged) scheduleVap();
    else if (state.selectedBarTime != null) scheduleVap();
    if (!hasCrosshair) {
      updateLegend(legendDefaultBar());
      return;
    }
    // 游標停在標籤上被鎖住時，legend 跟隨被鎖住的 K 棒（標籤所屬的那根），
    // 不要換成游標底下、標籤左側的鄰近 K 棒
    const bar =
      (hoverBarTime != null && state.barMap.get(hoverBarTime)) ||
      state.barMap.get(param.time);
    if (bar) updateLegend(bar);
  });

  // ---------------- 加註標籤點擊（捕獲階段，早於單根選取與價位帶手勢註冊） ----------------
  function annotationPillAt(clientX, clientY) {
    if (!annotationPills.length) return null;
    const rect = container.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    return (
      annotationPills.find(
        (pill) => x >= pill.x && x <= pill.x + pill.w && y >= pill.y && y <= pill.y + pill.h
      ) || null
    );
  }

  container.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      const hit = annotationPillAt(event.clientX, event.clientY);
      if (!hit) return;
      annotationPillPointer = { id: event.pointerId, t: performance.now() };
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === "function") {
        event.stopImmediatePropagation();
      }
      toggleBarAnnotation(hit.time, hit.interval, hit.field);
    },
    true
  );

  container.addEventListener("pointermove", (event) => {
    if (event.pointerType && event.pointerType !== "mouse") return;
    if (annotationPillAt(event.clientX, event.clientY)) {
      container.style.cursor = "pointer";
    } else if (container.style.cursor === "pointer") {
      container.style.cursor = "";
    }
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
    if (annotationPillPointer && annotationPillPointer.id === event.pointerId) {
      annotationPillPointer = null;
      return;
    }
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

  // ---------------- 價格帶選取手勢（僅點在 VAP 量條本身時攔截，捕獲階段） ----------------
  let bandDrag = null;
  let lastBandTap = null;

  function isCoarsePointer() {
    return (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: coarse)").matches
    );
  }

  function isChartTapExcluded(target) {
    return !!(target && target.closest && target.closest(".note-chart-star"));
  }

  function getBandContext() {
    const width = container.clientWidth;
    if (lastVapContext && lastVapContext.vap && lastVapContext.width === width) {
      return lastVapContext;
    }
    const logicalRange = chart.timeScale().getVisibleLogicalRange();
    if (!logicalRange || !state.bars.length) return null;
    const fromIdx = Math.max(0, Math.floor(logicalRange.from));
    const toIdx = Math.min(state.bars.length - 1, Math.ceil(logicalRange.to));
    if (toIdx < fromIdx) return null;
    const visibleBars = state.bars.slice(fromIdx, toIdx + 1);
    const vap = computeVisibleVap(visibleBars, compactVapBins(), state.volumeMetric);
    if (!vap) return null;
    const metrics = getVapStripMetrics(width);
    return {
      vap,
      fromIdx,
      toIdx,
      width,
      height: container.clientHeight,
      plotRight: metrics.plotRight,
      maxBarWidth: metrics.maxBarWidth,
      compactVap: metrics.compact,
      stripLeft: metrics.stripLeft,
    };
  }

  function bandPointFromEvent(event) {
    const rect = container.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function bandPlotHeight() {
    const ts = chart.timeScale();
    const timeH = typeof ts.height === "function" ? ts.height() : 0;
    return Math.max(0, container.clientHeight - timeH);
  }

  function bandPriceAtY(y, ctx) {
    const p = candleSeries.coordinateToPrice(y);
    if (p != null && Number.isFinite(p)) return p;
    if (!ctx || !ctx.vap || !ctx.vap.bins.length) return null;
    return y < 0 ? ctx.vap.bins[ctx.vap.bins.length - 1].high : ctx.vap.bins[0].low;
  }

  function resolveBandPrice(price, altKey, ctx) {
    if (price == null || !Number.isFinite(price)) return null;
    if (altKey || !ctx || !ctx.vap) return price;
    return snapPriceToBinEdges(price, ctx.vap.bins);
  }

  function bandBinSize(ctx) {
    if (!ctx || !ctx.vap || !ctx.vap.bins.length) return 0;
    return ctx.vap.bins[0].high - ctx.vap.bins[0].low;
  }

  function vapBinAtPrice(price, ctx) {
    if (!ctx || !ctx.vap || !ctx.vap.bins || !ctx.vap.bins.length) return null;
    if (price == null || !Number.isFinite(price)) return null;
    const bins = ctx.vap.bins;
    const found = bins.find((b) => price >= b.low && price < b.high);
    if (found) return found;
    if (price < bins[0].low) return bins[0];
    return bins[bins.length - 1];
  }

  function vapBarLeft(bin, ctx) {
    if (!bin || !ctx || !ctx.vap || !(ctx.vap.maxBinVol > 0) || !(bin.totalVol > 0)) return null;
    const totalW = (bin.totalVol / ctx.vap.maxBinVol) * ctx.maxBarWidth;
    if (!(totalW > 0)) return null;
    return ctx.plotRight - totalW;
  }

  function isPointOnVapBinBar(pt, ctx, price, tolX) {
    const left = vapBarLeft(vapBinAtPrice(price, ctx), ctx);
    return left != null && pt.x >= left - tolX && pt.x <= ctx.plotRight;
  }

  function vapBarLeftNearPrice(price, ctx) {
    const binSize = bandBinSize(ctx);
    const eps = binSize > 0 ? binSize * 0.01 : 1e-9;
    const candidates = [vapBinAtPrice(price - eps, ctx), vapBinAtPrice(price + eps, ctx)];
    let left = null;
    for (const bin of candidates) {
      const bLeft = vapBarLeft(bin, ctx);
      if (bLeft != null && (left == null || bLeft < left)) left = bLeft;
    }
    return left;
  }

  function isPointOnBandBars(pt, ctx, band, tolX) {
    if (!ctx || !ctx.vap || !ctx.vap.bins) return false;
    let left = null;
    for (const bin of ctx.vap.bins) {
      if (!(bin.high > band.low && bin.low < band.high)) continue;
      const bLeft = vapBarLeft(bin, ctx);
      if (bLeft != null && (left == null || bLeft < left)) left = bLeft;
    }
    return left != null && pt.x >= left - tolX && pt.x <= ctx.plotRight;
  }

  function restoreChartDragOptions() {
    chart.applyOptions({
      handleScroll: { pressedMouseMove: true },
      handleScale: { pressedMouseMove: true },
    });
    container.style.cursor = "";
  }

  function cancelBandDrag() {
    if (!bandDrag) return;
    state.bandSelection = bandDrag.orig;
    bandDrag = null;
    restoreChartDragOptions();
    scheduleVap();
  }

  container.addEventListener(
    "pointerdown",
    (event) => {
      if (isChartTapExcluded(event.target)) return;
      if (bandDrag) {
        cancelBandDrag();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.pointerType === "mouse" && event.button !== 0) return;
      if (!state.bars.length) return;
      const ctx = getBandContext();
      if (!ctx || !ctx.vap) return;
      const pt = bandPointFromEvent(event);
      if (pt.x > ctx.plotRight) return;
      if (pt.y < 0 || pt.y > bandPlotHeight()) return;
      const rawPrice = bandPriceAtY(pt.y, ctx);
      if (rawPrice == null) return;

      // 只攔截點在 VAP 量條本身的點擊；量條左側的 K 棒區域放行給單根分價量選取，避免熱區重疊。
      const coarsePointer = event.pointerType === "touch" || isCoarsePointer();
      const tolX = coarsePointer ? 12 : 4;
      let mode = "create";
      const sel = state.bandSelection;
      if (sel) {
        const yHigh = candleSeries.priceToCoordinate(sel.high);
        const yLow = candleSeries.priceToCoordinate(sel.low);
        const tol = coarsePointer ? 16 : 9;
        const nearHigh = yHigh != null && Math.abs(pt.y - yHigh) <= tol;
        const nearLow = yLow != null && Math.abs(pt.y - yLow) <= tol;
        if (nearHigh || nearLow) {
          const edge = nearHigh ? sel.high : sel.low;
          const edgeLeft = vapBarLeftNearPrice(edge, ctx);
          const handleHit = pt.x >= ctx.plotRight - 24 - tolX;
          if ((edgeLeft != null && pt.x >= edgeLeft - tolX) || handleHit) {
            mode = nearHigh ? "resizeHigh" : "resizeLow";
          } else if (isPointOnVapBinBar(pt, ctx, rawPrice, tolX)) {
            mode = "create";
          } else {
            return;
          }
        } else if (
          yHigh != null &&
          yLow != null &&
          pt.y >= Math.min(yHigh, yLow) &&
          pt.y <= Math.max(yHigh, yLow) &&
          isPointOnBandBars(pt, ctx, sel, tolX)
        ) {
          mode = "move";
        } else if (isPointOnVapBinBar(pt, ctx, rawPrice, tolX)) {
          mode = "create";
        } else {
          return;
        }
      } else if (!isPointOnVapBinBar(pt, ctx, rawPrice, tolX)) {
        return;
      }

      bandDrag = {
        id: event.pointerId,
        mode,
        startClientX: event.clientX,
        startClientY: event.clientY,
        t: performance.now(),
        grabPrice: rawPrice,
        startPrice: resolveBandPrice(rawPrice, event.altKey, ctx),
        orig: sel ? { low: sel.low, high: sel.high } : null,
        moved: false,
      };
      if (state.selectedBarTime != null) clearBarSelection(false);
      chartPointerDown = null;
      lastChartTap = null;
      chart.applyOptions({
        handleScroll: { pressedMouseMove: false },
        handleScale: { pressedMouseMove: false },
      });
      container.style.cursor = "ns-resize";
      event.preventDefault();
      event.stopPropagation();
    },
    true
  );

  window.addEventListener("pointermove", (event) => {
    if (!bandDrag || event.pointerId !== bandDrag.id) return;
    const ctx = getBandContext();
    if (!ctx || !ctx.vap) return;
    const pt = bandPointFromEvent(event);
    const dist = Math.hypot(event.clientX - bandDrag.startClientX, event.clientY - bandDrag.startClientY);
    if (dist > 4) bandDrag.moved = true;
    if (!bandDrag.moved) return;

    const rawPrice = bandPriceAtY(pt.y, ctx);
    if (rawPrice == null) return;
    const bins = ctx.vap.bins;
    const minPrice = bins[0].low;
    const maxPrice = bins[bins.length - 1].high;
    const resolved = resolveBandPrice(rawPrice, event.altKey, ctx);
    if (resolved == null) return;
    const clamped = Math.max(minPrice, Math.min(maxPrice, resolved));
    const binSize = bandBinSize(ctx);
    const range = maxPrice - minPrice;
    const minGap = event.altKey ? range * 0.001 : Math.max(binSize * 0.5, range * 0.001);
    let next = null;

    if (bandDrag.mode === "create") {
      const a = Math.max(minPrice, Math.min(maxPrice, bandDrag.startPrice));
      next = { low: Math.min(a, clamped), high: Math.max(a, clamped) };
    } else if (bandDrag.mode === "resizeHigh" && bandDrag.orig) {
      next = { low: bandDrag.orig.low, high: Math.max(clamped, bandDrag.orig.low + minGap) };
    } else if (bandDrag.mode === "resizeLow" && bandDrag.orig) {
      next = { low: Math.min(clamped, bandDrag.orig.high - minGap), high: bandDrag.orig.high };
    } else if (bandDrag.mode === "move" && bandDrag.orig) {
      let delta = rawPrice - bandDrag.grabPrice;
      if (!event.altKey && binSize > 0) delta = Math.round(delta / binSize) * binSize;
      let low = bandDrag.orig.low + delta;
      let high = bandDrag.orig.high + delta;
      if (low < minPrice) {
        low = minPrice;
        high = low + (bandDrag.orig.high - bandDrag.orig.low);
      }
      if (high > maxPrice) {
        high = maxPrice;
        low = high - (bandDrag.orig.high - bandDrag.orig.low);
      }
      next = { low, high };
    }
    if (next && next.high > next.low) {
      state.bandSelection = next;
      scheduleVap();
    }
  });

  function endBandDrag(event, canceled) {
    if (annotationPillPointer && annotationPillPointer.id === event.pointerId) {
      annotationPillPointer = null;
      return;
    }
    if (!bandDrag || event.pointerId !== bandDrag.id) return;
    const drag = bandDrag;
    bandDrag = null;
    restoreChartDragOptions();
    if (canceled) {
      state.bandSelection = drag.orig;
      scheduleVap();
      return;
    }
    const dist = Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY);
    if (!drag.moved && dist <= 4) {
      if (drag.mode === "create") {
        const ctx = getBandContext();
        if (ctx && ctx.vap) {
          const p = drag.grabPrice;
          let bin =
            ctx.vap.bins.find((b) => p >= b.low && p < b.high) ||
            (p >= ctx.vap.bins[ctx.vap.bins.length - 1].low ? ctx.vap.bins[ctx.vap.bins.length - 1] : null);
          if (bin) {
            const cur = state.bandSelection;
            if (cur && cur.low === bin.low && cur.high === bin.high) {
              state.bandSelection = null;
            } else {
              state.bandSelection = { low: bin.low, high: bin.high };
            }
          }
        }
      } else {
        const now = performance.now();
        const isDouble =
          !!lastBandTap &&
          now - lastBandTap.t <= 380 &&
          Math.hypot(event.clientX - lastBandTap.x, event.clientY - lastBandTap.y) <= 48;
        if (isDouble) {
          state.bandSelection = null;
          lastBandTap = null;
        } else {
          lastBandTap = { x: event.clientX, y: event.clientY, t: now };
        }
      }
      scheduleVap();
      return;
    }
    const sel = state.bandSelection;
    if (!sel || !(sel.high > sel.low)) {
      if (drag.mode === "create") {
        const ctx = getBandContext();
        let restored = null;
        if (ctx && ctx.vap) {
          const p = drag.grabPrice;
          restored =
            ctx.vap.bins.find((b) => p >= b.low && p < b.high) ||
            (p >= ctx.vap.bins[ctx.vap.bins.length - 1].low ? ctx.vap.bins[ctx.vap.bins.length - 1] : null);
          if (restored) restored = { low: restored.low, high: restored.high };
        }
        state.bandSelection = restored;
      } else {
        state.bandSelection = drag.orig;
      }
    }
    scheduleVap();
  }

  window.addEventListener("pointerup", (event) => endBandDrag(event, false));
  window.addEventListener("pointercancel", (event) => endBandDrag(event, true));

  document.addEventListener("keydown", (event) => {
    if (
      event.key === "Escape" &&
      (state.bandSelection || state.selectedBarTime != null)
    ) {
      clearBandSelection(true);
      clearBarSelection(true);
      return;
    }
    if (
      (event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight") &&
      !event.isComposing &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      !isTextEditable(document.activeElement)
    ) {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        const delta = event.key === "ArrowUp" ? 1 : -1;
        if (stepSelectedVapBin(delta)) event.preventDefault();
      } else {
        const delta = event.key === "ArrowLeft" ? -1 : 1;
        if (shiftVisibleRangeByOne(delta)) event.preventDefault();
      }
    }
  });

  // ---------------- 線圖快照：把目前調整好的畫面合成一張圖（貼入筆記或複製到剪貼簿） ----------------
  // 圖表本身與 VAP 覆蓋層都是 canvas，依畫面上的堆疊順序（z-index 再 DOM 順序）原樣畫進新畫布；
  // HTML 圖層（圖例、右上讀值、狀態訊息）不是 canvas，改依它們在畫面上的位置與計算後
  // 樣式（背景、邊框、字體、顏色）逐框重繪文字，版位與螢幕上看到的一致。深灰候選標籤只有游標
  // 停在 K 棒上才出現，按下按鈕時游標已離開圖表，畫面裡只剩已加註的亮色標籤，同螢幕所見。
  function traceSnapshotRoundRect(ctx, x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r || 0, w / 2, h / 2));
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") ctx.roundRect(x, y, w, h, rad);
    else ctx.rect(x, y, w, h);
  }

  function snapshotCaretOffset(node, x, y) {
    try {
      if (typeof document.caretRangeFromPoint === "function") {
        const caret = document.caretRangeFromPoint(x, y);
        return caret && caret.startContainer === node ? caret.startOffset : null;
      }
      if (typeof document.caretPositionFromPoint === "function") {
        const caret = document.caretPositionFromPoint(x, y);
        return caret && caret.offsetNode === node ? caret.offset : null;
      }
    } catch (_) {}
    return null;
  }

  function drawSnapshotDomOverlay(ctx, root, containerRect) {
    if (!root) return;
    const rootStyle = window.getComputedStyle(root);
    if (rootStyle.display === "none" || rootStyle.visibility === "hidden") return;
    const rootRect = root.getBoundingClientRect();
    if (!rootRect.width || !rootRect.height) return;
    const rel = (rect) => ({
      x: rect.left - containerRect.left,
      y: rect.top - containerRect.top,
      w: rect.width,
      h: rect.height,
    });
    ctx.save();
    // 背景與邊框：根元素與所有後代依 DOM 順序（父先於子）畫出圓角框
    const elements = [root, ...Array.from(root.querySelectorAll("*"))];
    for (const nodeEl of elements) {
      const style = window.getComputedStyle(nodeEl);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const rect = rel(nodeEl.getBoundingClientRect());
      if (!rect.w || !rect.h) continue;
      const radius = parseFloat(style.borderTopLeftRadius) || 0;
      const bg = style.backgroundColor || "";
      if (bg && bg !== "transparent" && !/rgba\([^)]*,\s*0(?:\.0+)?\)$/.test(bg)) {
        ctx.fillStyle = bg;
        traceSnapshotRoundRect(ctx, rect.x, rect.y, rect.w, rect.h, radius);
        ctx.fill();
      }
      const borderW = parseFloat(style.borderTopWidth) || 0;
      if (borderW > 0 && style.borderTopStyle !== "none" && style.borderTopStyle !== "hidden") {
        ctx.strokeStyle = style.borderTopColor;
        ctx.lineWidth = borderW;
        ctx.setLineDash(style.borderTopStyle === "dashed" ? [3, 2] : []);
        traceSnapshotRoundRect(
          ctx,
          rect.x + borderW / 2,
          rect.y + borderW / 2,
          Math.max(0, rect.w - borderW),
          Math.max(0, rect.h - borderW),
          Math.max(0, radius - borderW / 2)
        );
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    // 文字：裁到根元素的範圍內（圖例的品名省略號等截斷效果才會跟畫面一致），依每個文字節點
    // 的實際版位與父元素字體顏色逐段畫出；跨行折行的節點盡量以 caret 位置切出每行片段
    const rootRel = rel(rootRect);
    traceSnapshotRoundRect(
      ctx,
      rootRel.x,
      rootRel.y,
      rootRel.w,
      rootRel.h,
      parseFloat(rootStyle.borderTopLeftRadius) || 0
    );
    ctx.clip();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let textNode = walker.nextNode();
    while (textNode) {
      const text = textNode.nodeValue || "";
      if (text.trim()) {
        const parentEl = textNode.parentElement;
        const style = parentEl ? window.getComputedStyle(parentEl) : rootStyle;
        const range = document.createRange();
        range.selectNodeContents(textNode);
        const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
        if (rects.length) {
          let fragments = rects.map(() => text);
          if (rects.length > 1) {
            const clipped = rects.map((rect) => {
              const midY = rect.top + rect.height / 2;
              const start = snapshotCaretOffset(textNode, rect.left + 1, midY);
              const end = snapshotCaretOffset(textNode, Math.max(rect.left + 1, rect.right - 1), midY);
              return start == null || end == null || end < start ? null : text.slice(start, end);
            });
            fragments =
              clipped.every((part) => part != null && part !== "")
                ? clipped
                : rects.map((_, idx) => (idx === 0 ? text : ""));
          }
          ctx.font = `${style.fontWeight || 400} ${style.fontSize || "13px"} ${style.fontFamily || "sans-serif"}`;
          ctx.fillStyle = style.color || "#e5e7eb";
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          // 父元素以省略號截斷（圖例品名）時，文字範圍會量到全文寬度，直接畫出會溢出蓋到後面的標籤；
          // 改在父元素框內依可用寬度截字並補上省略號，和畫面一致
          const parentRect = parentEl ? parentEl.getBoundingClientRect() : null;
          const isEllipsis = !!(
            parentRect &&
            style.textOverflow === "ellipsis" &&
            parentEl.scrollWidth > parentEl.clientWidth + 1
          );
          rects.forEach((rect, idx) => {
            if (!fragments[idx]) return;
            const drawY = rect.top - containerRect.top + rect.height / 2;
            if (isEllipsis && idx === 0) {
              const maxW = Math.max(0, parentRect.width - ctx.measureText("…").width);
              let display = fragments[idx];
              while (display && ctx.measureText(display).width > maxW) display = display.slice(0, -1);
              ctx.save();
              ctx.beginPath();
              ctx.rect(
                parentRect.left - containerRect.left,
                parentRect.top - containerRect.top,
                parentRect.width,
                parentRect.height
              );
              ctx.clip();
              ctx.fillText(`${display}…`, rect.left - containerRect.left, drawY);
              ctx.restore();
              return;
            }
            ctx.fillText(fragments[idx], rect.left - containerRect.left, drawY);
          });
        }
        range.detach();
      }
      textNode = walker.nextNode();
    }
    ctx.restore();
  }

  // 圖表元件的浮水印是內嵌 SVG 不是 canvas，序列化後以圖片載入，畫在它在畫面上的圖層位置
  // （z-index 3：圖表 canvas 之上、VAP 覆蓋層之下）；載入失敗就略過，不讓快照整張失敗
  async function loadSnapshotSvgImages(containerRect, dpr) {
    const loaded = [];
    const svgs = Array.from(container.querySelectorAll(".tv-lightweight-charts svg"));
    for (const svg of svgs) {
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      let url = null;
      try {
        const clone = svg.cloneNode(true);
        // 路徑填色用 CSS 變數（var(--fill) 等）定義在圖表注入的 style 裡，獨立載入 SVG 時會失效；
        // 先替換成計算後的實際顏色再序列化
        const origPaths = svg.querySelectorAll("path");
        const clonePaths = clone.querySelectorAll("path");
        origPaths.forEach((pathEl, idx) => {
          const clonePath = clonePaths[idx];
          if (clonePath) clonePath.setAttribute("fill", window.getComputedStyle(pathEl).fill);
        });
        clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        clone.setAttribute("width", String(Math.max(1, Math.round(rect.width * dpr))));
        clone.setAttribute("height", String(Math.max(1, Math.round(rect.height * dpr))));
        const xml = new XMLSerializer().serializeToString(clone);
        url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
        const img = new Image();
        img.src = url;
        if (typeof img.decode === "function") await img.decode();
        else await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; });
        loaded.push({
          img,
          url,
          x: rect.left - containerRect.left,
          y: rect.top - containerRect.top,
          w: rect.width,
          h: rect.height,
        });
      } catch (_) {
        if (url) URL.revokeObjectURL(url);
      }
    }
    return loaded;
  }

  async function getSnapshotCanvas() {
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (!width || !height || !state.bars.length) return null;
    const dpr = window.devicePixelRatio || 1;
    const snap = document.createElement("canvas");
    snap.width = Math.max(1, Math.round(width * dpr));
    snap.height = Math.max(1, Math.round(height * dpr));
    const ctx = snap.getContext("2d");
    if (!ctx) return null;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#0b0f17";
    ctx.fillRect(0, 0, width, height);
    const containerRect = container.getBoundingClientRect();
    const layers = Array.from(container.querySelectorAll("canvas"))
      .map((cv, index) => {
        const rect = cv.getBoundingClientRect();
        const z = parseInt(window.getComputedStyle(cv).zIndex, 10);
        return {
          cv,
          index,
          z: Number.isFinite(z) ? z : 0,
          x: rect.left - containerRect.left,
          y: rect.top - containerRect.top,
          w: rect.width,
          h: rect.height,
        };
      })
      .filter((layer) => layer.w > 0 && layer.h > 0 && layer.cv.width > 0 && layer.cv.height > 0)
      .sort((a, b) => a.z - b.z || a.index - b.index);
    const svgImages = await loadSnapshotSvgImages(containerRect, dpr);
    let svgDrawn = false;
    const drawSvgImages = () => {
      if (svgDrawn) return;
      svgDrawn = true;
      for (const svgImage of svgImages) {
        try {
          ctx.drawImage(svgImage.img, svgImage.x, svgImage.y, svgImage.w, svgImage.h);
        } catch (_) {}
        URL.revokeObjectURL(svgImage.url);
      }
    };
    for (const layer of layers) {
      if (layer.z >= 4) drawSvgImages();
      try {
        ctx.drawImage(layer.cv, layer.x, layer.y, layer.w, layer.h);
      } catch (_) {}
    }
    drawSvgImages();
    // 投資筆記圖示（星號與目前篇的圖示）是切換日期的導航輔助，不是分析內容，快照不要帶入
    drawSnapshotDomOverlay(ctx, legendEl, containerRect);
    drawSnapshotDomOverlay(ctx, readoutEl, containerRect);
    drawSnapshotDomOverlay(ctx, statusEl, containerRect);
    return snap;
  }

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
    jumpToDateRange,
    getBarDateRange,
    getState: () => state,
    clearSelection: () => {
      clearBandSelection(true);
      clearBarSelection(true);
    },
    setNotes(notes) {
      state.notes = Array.isArray(notes) ? notes : [];
      buildNoteStars();
    },
    setNoteDate(dateKey) {
      state.noteDate = dateKey || "";
      refreshNoteStarCurrent();
    },
    setAnnotations(list) {
      state.barAnnotations = normalizeBarAnnotations(list);
      scheduleVap();
    },
    getAnnotations() {
      return cloneBarAnnotations(state.barAnnotations);
    },
    setLocked,
    isLocked() {
      return state.locked;
    },
    getAnnotationPills() {
      return annotationPills.map((pill) => ({ ...pill }));
    },
    getSnapshotCanvas,
    async getSnapshotBlob(mimeType = "image/png") {
      const canvas = await getSnapshotCanvas();
      if (!canvas) return null;
      return new Promise((resolve) => {
        try {
          canvas.toBlob((blob) => resolve(blob), mimeType);
        } catch (_) {
          resolve(null);
        }
      });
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
