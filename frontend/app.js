(() => {
  const TF_LABELS = {
    "5m": "5m",
    "15m": "15m",
    "60m": "60m",
    "1d": "日K",
    "1w": "週K",
    "1mo": "月K",
  };

  // 每頁從後端載入的 K 棒數；更早的資料靠左緣載入線分頁補入，避免一次載入全部。
  const CHART_PAGE_SIZE = 3000;

  const GRADE_LABELS = {
    ultra_high: "超大量",
    high: "高量",
    normal: "均量",
    low: "縮量",
    none: "無資料",
  };

  const state = {
    symbol: "2330.TW",
    name: "台積電",
    market: "TW",
    interval: "1d",
    volumeMetric: "volume", // "volume" | "amount"; ^TWII defaults to amount from the API
    volumeMetricUserSet: false,
    twColorMode: true, // true: 紅漲綠跌, false: 綠漲紅跌
    showMarkers: true,
    showVap: true,
    showNotes: true,
    vapBins: 40,
    selectedBarTime: null,
    selectedVap: null,
    selectedVapLoading: false,
    selectedVapSeq: 0,
    selectedVapBinIdx: null,
    bandSelection: null,
    bars: [],
    barMap: new Map(),
    hasOlderBars: false,
    loadingOlderBars: false,
    olderBarsSeq: 0,
    markers: [],
    notes: [],
    watchlist: [],
    lastSyncedAt: null,
    activeTagFilters: new Set(),
    suggestions: [],
    suggestIndex: -1,
    suggestQuery: "",
  };

  // DOM references
  const chartContainer = document.getElementById("chart-container");
  const vapCanvas = document.getElementById("vap-canvas");
  const vapCtx = vapCanvas.getContext("2d");
  const sidebar = document.getElementById("sidebar");
  const sidebarBackdrop = document.getElementById("sidebar-backdrop");
  const watchlistEl = document.getElementById("watchlist-container");
  const tagFilterBar = document.getElementById("tag-filter-bar");
  const symbolForm = document.getElementById("symbol-form");
  const symbolInput = document.getElementById("symbol-input");
  const symbolInputWrap = symbolInput.closest(".symbol-input-wrap");
  const symbolSuggest = document.getElementById("symbol-suggest");
  const btnAddWatchlist = document.getElementById("btn-add-watchlist");
  const btnToggleSidebar = document.getElementById("btn-toggle-sidebar");
  const btnToggleToolbar = document.getElementById("btn-toggle-toolbar");
  const topbar = document.getElementById("topbar");
  const btnColorScheme = document.getElementById("btn-color-scheme");
  const btnSync = document.getElementById("btn-sync");
  const brandVersionEl = document.getElementById("brand-version");
  const chkVpaMarkers = document.getElementById("chk-vpa-markers");
  const chkVap = document.getElementById("chk-vap");
  const selectVapBins = document.getElementById("vap-bins");
  const selectVolumeMetric = document.getElementById("volume-metric");
  const tfGroup = document.getElementById("tf-group");
  const loadingOverlay = document.getElementById("loading-overlay");
  const loadingText = document.getElementById("loading-text");
  const vapReadout = document.getElementById("vap-readout");
  const loadOlderLine = document.getElementById("load-older-line");
  const loadOlderBtn = document.getElementById("load-older-btn");
  const uiTooltip = document.getElementById("ui-tooltip");
  const toastEl = document.getElementById("toast");
  const chkNotes = document.getElementById("chk-notes");
  const noteStarsLayer = document.getElementById("note-stars");
  const notePreview = document.getElementById("note-preview");
  const noteMenu = document.getElementById("note-menu");
  const noteMenuBackdrop = document.getElementById("note-menu-backdrop");
  const noteMenuTitle = document.getElementById("note-menu-title");
  const noteMenuSub = document.getElementById("note-menu-sub");
  const noteMenuEdit = document.getElementById("note-menu-edit");
  const noteMenuDelete = document.getElementById("note-menu-delete");
  const btnChartRange = document.getElementById("btn-chart-range");
  const chartRangeBackdrop = document.getElementById("chart-range-backdrop");
  const chartRangeDialog = document.getElementById("chart-range-dialog");
  const chartRangePresets = document.getElementById("chart-range-presets");
  const chartRangeFrom = document.getElementById("chart-range-from");
  const chartRangeTo = document.getElementById("chart-range-to");
  const chartRangeText = document.getElementById("chart-range-text");
  const chartRangePreview = document.getElementById("chart-range-preview");
  const chartRangeError = document.getElementById("chart-range-error");
  const chartRangeCancel = document.getElementById("chart-range-cancel");
  const chartRangeApply = document.getElementById("chart-range-apply");
  const chartRangeClose = document.getElementById("chart-range-close");
  const chartRangeCopy = document.getElementById("chart-range-copy");
  let chartRangeReturnFocus = null;

  const lgSymbol = document.getElementById("lg-symbol");
  const lgName = document.getElementById("lg-name");
  const lgTf = document.getElementById("lg-tf");
  const lgTime = document.getElementById("lg-time");
  const lgOhlc = document.getElementById("lg-ohlc");
  const lgVpa = document.getElementById("lg-vpa");
  const vpaBaseVolEl = document.getElementById("vpa-base-vol");
  const floatingLegend = document.getElementById("floating-legend");

  // 查價模式（十字線按住中）：訊息框 100%；瀏覽模式：訊息框縮小單列
  // 僅觸控裝置（iOS）生效，桌機維持完整圖例
  const mqCoarsePointer = window.matchMedia("(pointer: coarse)");
  function setLegendInspecting(inspecting) {
    if (floatingLegend) {
      floatingLegend.classList.toggle("legend-dim", mqCoarsePointer.matches && !inspecting);
    }
  }

  let toastTimer = null;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 3200);
  }

  function setLoading(active, msg = "載入中...") {
    loadingText.textContent = msg;
    loadingOverlay.classList.toggle("hidden", !active);
  }

  // Top-right sync button: shows the current symbol's last sync time
  // (backend last_synced_at, updated by manual and scheduled syncs) and
  // still triggers an immediate sync when clicked.
  function formatSyncTime(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())},${pad(
      d.getHours()
    )}:${pad(d.getMinutes())}`;
  }

  function renderSyncButton() {
    if (!btnSync) return;
    const item = state.watchlist.find((i) => i.symbol === state.symbol);
    const iso = state.lastSyncedAt || (item && item.last_synced_at) || null;
    const text = formatSyncTime(iso);
    btnSync.textContent = text ? `同步：${text}` : "同步：尚未同步";
    btnSync.title = state.symbol
      ? `立即同步 ${state.symbol} 最新資料`
      : "立即同步最新資料";
  }

  function getPalette() {
    if (state.twColorMode) {
      return {
        up: "#ef4444",
        down: "#22c55e",
        upSoft: "rgba(239, 68, 68, 0.42)",
        downSoft: "rgba(34, 197, 94, 0.42)",
        upVap: "rgba(239, 68, 68, 0.46)",
        downVap: "rgba(34, 197, 94, 0.42)",
        upVapStrong: "rgba(239, 68, 68, 0.92)",
        downVapStrong: "rgba(34, 197, 94, 0.88)",
        neutralVapStrong: "rgba(148, 163, 184, 0.88)",
      };
    }
    return {
      up: "#22c55e",
      down: "#ef4444",
      upSoft: "rgba(34, 197, 94, 0.42)",
      downSoft: "rgba(239, 68, 68, 0.42)",
      upVap: "rgba(34, 197, 94, 0.46)",
      downVap: "rgba(239, 68, 68, 0.42)",
      upVapStrong: "rgba(34, 197, 94, 0.92)",
      downVapStrong: "rgba(239, 68, 68, 0.88)",
      neutralVapStrong: "rgba(148, 163, 184, 0.88)",
    };
  }

  function volumeColorForBar(bar) {
    if (bar.volume_grade === "ultra_high") {
      return "#e040fb";
    }
    if (bar.volume_grade === "high") {
      return "#f59e0b";
    }
    if (bar.volume_grade === "normal") {
      return "rgba(56, 189, 248, 0.72)";
    }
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

  // Responsive helpers (iOS / mobile drawer)
  const mqMobile = window.matchMedia("(max-width: 900px)");
  const isMobileLayout = () => mqMobile.matches;
  const isCoarsePointer = () =>
    window.matchMedia("(pointer: coarse)").matches;
  const isShortLandscape = () => window.innerHeight <= 500;

  // ---------------- 共用圖表 tooltip（量比／幅比／分價量摘要） ----------------
  const TOOLTIP_TEXTS = {
    vapReadout:
      "分價量摘要。未選取 K 棒時顯示目前可見範圍的 POC 與 VA70%；POC 是成交量最大的價格格（控制點），VA70% 是從 POC 往上下逐格納入相鄰較大成交量，直到涵蓋約 70% 總量的價值區間 [下限 - 上限]。選取 K 棒後改顯示該根自己的分價量；游標吸附或按 ↑／↓ 鍵逐格切換時，末尾再附上該格成交量與買盤比例。",
    volRatio:
      "量比：當根 K 棒成交量 ÷ 20 期平均成交量（20MA）。1.0x 代表等於近 20 期平均；≥ 2.0x 為超大量、1.3 至 2.0x 為高量、0.7 至 1.3x 為均量、低於 0.7x 為縮量。",
    moveRatio:
      "幅比：當根收盤相對前收盤的淨變動 |收 − 前收|（等於實體加跳空）÷ 20 期平均 |收 − 前收|。大於 1 表示收盤確認的淨位移大於近 20 期平均；盤中留上影或長腳代表推進被拒絕，仍需搭配實體方向與影線判讀。",
  };
  let tooltipHideTimer = null;
  let activeTipTarget = null;

  function findTipTarget(target) {
    if (!target || typeof target.closest !== "function") return null;
    const el = target.closest("[data-tip-key]");
    if (!el) return null;
    const text = TOOLTIP_TEXTS[el.dataset.tipKey];
    if (!text) return null;
    return { el, text };
  }

  function hideUiTooltip() {
    clearTimeout(tooltipHideTimer);
    tooltipHideTimer = null;
    activeTipTarget = null;
    if (uiTooltip) uiTooltip.classList.add("hidden");
  }

  function positionUiTooltip(targetEl) {
    if (!uiTooltip) return;
    const rect = targetEl.getBoundingClientRect();
    const gap = 8;
    const tipW = uiTooltip.offsetWidth;
    const tipH = uiTooltip.offsetHeight;
    let left = rect.left + rect.width / 2 - tipW / 2;
    left = Math.max(8, Math.min(window.innerWidth - tipW - 8, left));
    let top = rect.bottom + gap;
    if (top + tipH > window.innerHeight - 8) {
      top = rect.top - tipH - gap;
    }
    top = Math.max(8, Math.min(window.innerHeight - tipH - 8, top));
    uiTooltip.style.left = `${Math.round(left)}px`;
    uiTooltip.style.top = `${Math.round(top)}px`;
  }

  function showUiTooltip(targetEl, text, pinned = false) {
    if (!uiTooltip || !text) return;
    clearTimeout(tooltipHideTimer);
    tooltipHideTimer = null;
    activeTipTarget = targetEl;
    uiTooltip.textContent = text;
    uiTooltip.classList.remove("hidden");
    positionUiTooltip(targetEl);
    if (pinned) {
      tooltipHideTimer = setTimeout(() => {
        if (activeTipTarget === targetEl) hideUiTooltip();
      }, 5000);
    }
  }

  document.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    const hit = findTipTarget(event.target);
    if (!hit) return;
    showUiTooltip(hit.el, hit.text, false);
  });

  document.addEventListener("pointerout", (event) => {
    if (event.pointerType === "touch") return;
    if (findTipTarget(event.relatedTarget)) return;
    if (activeTipTarget) hideUiTooltip();
  });

  document.addEventListener("click", (event) => {
    const hit = findTipTarget(event.target);
    const isTouch = event.pointerType === "touch" || isCoarsePointer();
    if (hit) {
      if (isTouch) {
        if (activeTipTarget === hit.el && uiTooltip && !uiTooltip.classList.contains("hidden")) {
          hideUiTooltip();
        } else {
          showUiTooltip(hit.el, hit.text, true);
        }
      }
      return;
    }
    if (isTouch || activeTipTarget) hideUiTooltip();
  });

  document.addEventListener("focusin", (event) => {
    if (isCoarsePointer()) return;
    const hit = findTipTarget(event.target);
    if (hit) showUiTooltip(hit.el, hit.text, false);
  });

  document.addEventListener("focusout", (event) => {
    const hit = findTipTarget(event.target);
    if (hit && activeTipTarget === hit.el) hideUiTooltip();
  });

  window.addEventListener("resize", hideUiTooltip);

  function chartFontSize() {
    if (window.innerWidth <= 768 || isCoarsePointer()) return 12;
    return 17;
  }

  function chartRightOffset() {
    return isMobileLayout() ? 4 : 10;
  }

  function setSidebarOpen(open) {
    sidebar.classList.toggle("open", open);
    if (sidebarBackdrop) {
      sidebarBackdrop.classList.toggle("hidden", !open);
    }
  }

  function isSidebarOpen() {
    return sidebar.classList.contains("open");
  }

  function syncSidebarForViewport() {
    if (isMobileLayout()) {
      // Drawer mode: collapsed margin trick disabled via CSS, control with .open
      if (sidebarBackdrop && !isSidebarOpen()) {
        sidebarBackdrop.classList.add("hidden");
      }
    } else {
      // Desktop dock mode: clear drawer state
      sidebar.classList.remove("open");
      if (sidebarBackdrop) sidebarBackdrop.classList.add("hidden");
    }
  }

  // Collapsible toolbar: default hidden on narrow / short screens to free chart space
  const TOOLBAR_KEY = "vpa-toolbar-collapsed";
  function defaultToolbarCollapsed() {
    return window.innerWidth <= 1100 || window.innerHeight <= 500;
  }
  function setToolbarCollapsed(collapsed, save = true) {
    if (!topbar) return;
    topbar.classList.toggle("toolbar-collapsed", collapsed);
    if (btnToggleToolbar) {
      btnToggleToolbar.textContent = collapsed ? "▾" : "▴";
      btnToggleToolbar.setAttribute("aria-expanded", collapsed ? "false" : "true");
      btnToggleToolbar.title = collapsed ? "展開工具列" : "收合工具列";
    }
    if (save) {
      try {
        localStorage.setItem(TOOLBAR_KEY, collapsed ? "1" : "0");
      } catch (_) {}
    }
  }
  function initToolbarCollapsed() {
    let stored = null;
    try {
      stored = localStorage.getItem(TOOLBAR_KEY);
    } catch (_) {}
    if (stored === "1") return true;
    if (stored === "0") return false;
    return defaultToolbarCollapsed();
  }

  // Initialize Lightweight Charts
  const chart = LightweightCharts.createChart(chartContainer, {
    layout: {
      background: { type: "solid", color: "#0b0f17" },
      textColor: "#9ca3af",
      fontSize: chartFontSize(),
    },
    grid: {
      vertLines: { color: "rgba(36, 48, 71, 0.45)" },
      horzLines: { color: "rgba(36, 48, 71, 0.45)" },
    },
    crosshair: {
      mode: LightweightCharts.CrosshairMode.Normal,
      vertLine: { color: "rgba(56, 189, 248, 0.4)", labelBackgroundColor: "#1f2937" },
      horzLine: { color: "rgba(56, 189, 248, 0.4)", labelBackgroundColor: "#1f2937" },
    },
    rightPriceScale: {
      borderColor: "#243047",
      scaleMargins: { top: 0.08, bottom: 0.26 },
    },
    timeScale: {
      borderColor: "#243047",
      timeVisible: true,
      secondsVisible: false,
      rightOffset: chartRightOffset(),
    },
    localization: {
      timeFormatter: (ts) => formatTimestamp(ts, state.interval, state.market),
    },
  });

  // 按住 Alt（macOS 的 Option 鍵）時暫時關閉滾輪水平平移，只保留垂直滾動縮放，
  // 濾掉觸控板斜滑混入的水平位移，讓縮放只改變 K 棒寬度。套件原生沒有修飾鍵鎖軸，
  // 靠的是在捕捉階段依事件當下的 altKey 切換 handleScroll.mouseWheel：套件自身的
  // wheel 監聽在內層元素上，捕捉階段先執行，改好的選項會在同一顆事件被讀到。
  let altWheelPanLocked = false;
  function setAltWheelPanLock(locked) {
    if (locked === altWheelPanLocked) return;
    altWheelPanLocked = locked;
    const scrollOptions = chart.options().handleScroll;
    chart.applyOptions({
      handleScroll: {
        ...(scrollOptions && typeof scrollOptions === "object" ? scrollOptions : {}),
        mouseWheel: !locked,
      },
    });
  }
  chartContainer.addEventListener(
    "wheel",
    (event) => setAltWheelPanLock(!!event.altKey),
    { capture: true, passive: true }
  );
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Alt") return;
    event.preventDefault();
    setAltWheelPanLock(true);
  });
  document.addEventListener("keyup", (event) => {
    if (event.key !== "Alt") return;
    event.preventDefault();
    setAltWheelPanLock(false);
  });
  window.addEventListener("blur", () => setAltWheelPanLock(false));

  const candleSeries = chart.addCandlestickSeries({
    upColor: "#ef4444",
    downColor: "#22c55e",
    borderUpColor: "#ef4444",
    borderDownColor: "#22c55e",
    wickUpColor: "#ef4444",
    wickDownColor: "#22c55e",
  });

  const volumeSeries = chart.addHistogramSeries({
    priceFormat: { type: "volume" },
    priceScaleId: "",
    priceLineVisible: false,
    lastValueVisible: false,
  });

  volumeSeries.priceScale().applyOptions({
    scaleMargins: { top: 0.78, bottom: 0.0 },
  });

  const volMaSeries = chart.addLineSeries({
    priceFormat: { type: "volume" },
    priceScaleId: "",
    color: "rgba(255, 255, 255, 0.9)",
    lineWidth: 2,
    lineStyle: LightweightCharts.LineStyle.Dashed,
    priceLineVisible: false,
    lastValueVisible: false,
    crosshairMarkerVisible: false,
  });

  volMaSeries.priceScale().applyOptions({
    scaleMargins: { top: 0.78, bottom: 0.0 },
  });

  function formatTimestamp(tsSec, interval, market) {
    const dt = new Date(tsSec * 1000);
    const tz = market === "TW" ? "Asia/Taipei" : "America/New_York";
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
      : {
          timeZone: tz,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        };
    return new Intl.DateTimeFormat("zh-TW", opts).format(dt);
  }

  function formatVolume(vol) {
    if (vol >= 1e12) return (vol / 1e12).toFixed(2) + "兆";
    if (vol >= 1e8) return (vol / 1e8).toFixed(2) + "億";
    if (vol >= 1e4) return (vol / 1e4).toFixed(1) + "萬";
    return Math.round(vol).toLocaleString();
  }

  // 量單位切換：metric 為 "amount" 時數值是成交金額（元），否則是股數，
  // 唯獨 ^TWII 的 Yahoo 量尺度是張數；後端依同一 metric 回傳量比與等級
  function metricUnitSuffix(metric) {
    const m = metric || state.volumeMetric;
    if (m === "amount") {
      return state.market === "TW" || state.symbol === "^TWII" ? "元" : "美元";
    }
    return state.symbol === "^TWII" ? "張" : "股";
  }

  function formatMetricValue(val, metric) {
    if (val == null || !Number.isFinite(val)) return "--";
    return formatVolume(val) + metricUnitSuffix(metric);
  }

  function getBarMetricValue(bar) {
    if (!bar) return 0;
    if (state.volumeMetric === "amount") {
      const amt = Number(bar.amount);
      return Number.isFinite(amt) && amt > 0 ? amt : 0;
    }
    const v = Number(bar.metric_value != null ? bar.metric_value : bar.volume);
    return Number.isFinite(v) ? v : 0;
  }

  function getMetricLabel(metric) {
    const m = metric || state.volumeMetric;
    if (m === "amount") {
      if (state.symbol === "^TWII") return "金額（元，證交所全市場成交金額）";
      return state.market === "TW"
        ? "金額（元，量×收盤估算）"
        : "金額（美元，量×收盤估算）";
    }
    return state.symbol === "^TWII" ? "量（張，Yahoo）" : "量（股）";
  }

  function amountMetricAvailable() {
    if (!state.bars.length) return false;
    if (state.symbol === "^TWII") {
      return state.bars.some((b) => Number(b.amount || 0) > 0);
    }
    if (state.symbol.startsWith("^")) return false;
    return true;
  }

  function renderVolumeMetricControl() {
    if (!selectVolumeMetric) return;
    const volOpt = selectVolumeMetric.querySelector('option[value="volume"]');
    const amtOpt = selectVolumeMetric.querySelector('option[value="amount"]');
    if (volOpt) {
      volOpt.textContent = state.symbol === "^TWII" ? "量（張）" : "量（股）";
    }
    if (amtOpt) {
      amtOpt.textContent =
        state.symbol === "^TWII"
          ? "金額（元）"
          : state.market === "TW"
            ? "金額（元，估算）"
            : "金額（估算）";
      amtOpt.disabled = !amountMetricAvailable();
    }
    selectVolumeMetric.value = state.volumeMetric;
    selectVolumeMetric.title =
      state.symbol === "^TWII"
        ? "大盤量單位：金額為證交所全市場成交金額（元），量為 Yahoo 張數；切換後量柱、均量、量比與分價量改用該單位計算"
        : "量單位：股數為成交股數，金額為股數×收盤價估算（台股為元、美股為美元）；切換後量柱、均量、量比與分價量改用該單位計算";
    TOOLTIP_TEXTS.volRatio = `量比：當根${getMetricLabel()} ÷ 20 期平均${getMetricLabel()}。1.0x 代表等於近 20 期平均；≥ 2.0x 為超大量、1.3 至 2.0x 為高量、0.7 至 1.3x 為均量、低於 0.7x 為縮量。`;
  }

  function formatPrice(val) {
    if (val == null) return "--";
    return val >= 100 ? val.toFixed(2) : val.toFixed(3).replace(/0$/, "");
  }

  // 無量能資料的 K 棒（例如指數代理量能開始前的年份）：後端給
  // volume_grade "none" 與 metric_available false，不得顯示成 0 量或 1.0x。
  function isMetricMissing(bar) {
    return !!bar && (bar.volume_grade === "none" || bar.metric_available === false);
  }

  function getBarBaseVolume(bar) {
    if (!bar || isMetricMissing(bar)) return null;
    if (bar.metric_ma20 != null && Number.isFinite(bar.metric_ma20)) {
      return bar.metric_ma20;
    }
    if (bar.vol_ma20 != null && Number.isFinite(bar.vol_ma20)) {
      return bar.vol_ma20;
    }
    const metricValue = getBarMetricValue(bar);
    const ratio =
      bar.metric_ratio != null && Number.isFinite(bar.metric_ratio)
        ? bar.metric_ratio
        : bar.vol_ratio;
    if (ratio > 0 && metricValue > 0) {
      return metricValue / ratio;
    }
    return null;
  }

  function legendDefaultBar() {
    if (state.selectedBarTime != null) {
      const selected = state.barMap.get(state.selectedBarTime);
      if (selected) return selected;
    }
    return state.bars.length ? state.bars[state.bars.length - 1] : null;
  }

  function updateLegend(bar) {
    lgSymbol.textContent = state.symbol;
    lgName.textContent = state.name && state.name !== state.symbol ? state.name : "";
    lgTf.textContent = TF_LABELS[state.interval] || state.interval;

    if (!bar) {
      lgTime.textContent = "";
      lgOhlc.textContent = "無資料";
      lgVpa.innerHTML = "";
      if (activeTipTarget && !document.contains(activeTipTarget)) hideUiTooltip();
      return;
    }

    const idx = state.bars.indexOf(bar);
    const prevClose = idx > 0 ? state.bars[idx - 1].close : bar.open;
    const chg = prevClose > 0 ? ((bar.close - prevClose) / prevClose) * 100 : 0;
    const isUp = bar.close >= prevClose;
    const palette = getPalette();
    const chgColor = isUp ? palette.up : palette.down;
    const baseVol = getBarBaseVolume(bar);

    lgTime.textContent = formatTimestamp(bar.time, state.interval, state.market);
    const moveRatio = bar.net_move_ratio != null ? bar.net_move_ratio : 1;
    const metricMissing = isMetricMissing(bar);
    const volSpan = metricMissing
      ? `<span>量 <b>無資料</b> <small style="color:#9ca3af">(20MA --)</small></span>`
      : `<span>量 <b>${formatMetricValue(getBarMetricValue(bar))}</b> <small style="color:#9ca3af">(20MA ${baseVol != null ? formatMetricValue(baseVol) : "--"})</small></span>`;
    const volRatioSpan = metricMissing
      ? `<span>量比 <b>無資料</b></span>`
      : `<span class="legend-tip" data-tip-key="volRatio" tabindex="0">量比 <b>${Number(bar.vol_ratio || 0).toFixed(2)}x</b></span>`;
    lgOhlc.innerHTML = `
      <span>開 <b>${formatPrice(bar.open)}</b></span>
      <span>高 <b>${formatPrice(bar.high)}</b></span>
      <span>低 <b>${formatPrice(bar.low)}</b></span>
      <span>收 <b style="color:${chgColor}">${formatPrice(bar.close)}</b></span>
      <span style="color:${chgColor}">${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%</span>
      ${volSpan}
      ${volRatioSpan}
      <span class="legend-tip" data-tip-key="moveRatio" tabindex="0">幅比 <b>${Number(moveRatio).toFixed(2)}x</b></span>
    `;
    if (activeTipTarget && !document.contains(activeTipTarget)) hideUiTooltip();

    const gradeText = GRADE_LABELS[bar.volume_grade] || bar.volume_grade;
    let vpaHtml = `<span class="vpa-badge ${bar.volume_grade}">量能: ${gradeText}</span>`;
    if (bar.signal_label) {
      vpaHtml += `<span class="vpa-signal-pill ${bar.volume_grade}">${bar.signal_label}</span>`;
      vpaHtml += `<span class="vpa-desc">${bar.signal_desc}</span>`;
    }
    lgVpa.innerHTML = vpaHtml;
  }

  function applyChartSeriesData() {
    const palette = getPalette();
    candleSeries.applyOptions({
      upColor: palette.up,
      downColor: palette.down,
      borderUpColor: palette.up,
      borderDownColor: palette.down,
      wickUpColor: palette.up,
      wickDownColor: palette.down,
    });

    const candleData = state.bars.map((b) => ({
      time: b.time,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
    }));
    const volumeData = state.bars.map((b) => ({
      time: b.time,
      value: getBarMetricValue(b),
      color: volumeColorForBar(b),
    }));
    const volMaData = state.bars
      .map((b) => {
        const baseVol = getBarBaseVolume(b);
        return baseVol != null ? { time: b.time, value: baseVol } : null;
      })
      .filter(Boolean);

    candleSeries.setData(candleData);
    volumeSeries.setData(volumeData);
    volMaSeries.setData(volMaData);

    if (state.showMarkers) {
      const styledMarkers = state.markers.map((m) => {
        const style = markerStyleForSignal(m.signal);
        return {
          time: m.time,
          position: m.position,
          color: style.color,
          shape: style.shape,
          text: style.text,
          size: 0,
        };
      });
      candleSeries.setMarkers(styledMarkers);
    } else {
      candleSeries.setMarkers([]);
    }

    if (state.bars.length > 0) {
      const latestBar = state.bars[state.bars.length - 1];
      const latestBase = getBarBaseVolume(latestBar);
      if (vpaBaseVolEl) {
        vpaBaseVolEl.textContent = latestBase != null ? `基準 20MA: ${formatMetricValue(latestBase)}` : "基準 20MA: --";
      }
      updateLegend(legendDefaultBar());
    } else {
      if (vpaBaseVolEl) vpaBaseVolEl.textContent = "基準 20MA: --";
      updateLegend(null);
    }
  }

  // ---------------- 載入更早 K 棒（左緣載入線） ----------------
  function updateLoadOlderLinePosition() {
    if (!loadOlderLine || !loadOlderBtn) return;
    loadOlderBtn.disabled = state.loadingOlderBars;
    loadOlderBtn.textContent = state.loadingOlderBars ? "…" : "‹";
    const firstBar = state.bars[0];
    if (!state.hasOlderBars || !firstBar) {
      loadOlderLine.classList.add("hidden");
      loadOlderBtn.classList.add("hidden");
      return;
    }
    const x = chart.timeScale().timeToCoordinate(firstBar.time);
    const width = chartContainer.clientWidth;
    const priceScaleWidth = chart.priceScale("right").width() || 0;
    const plotRight = Math.max(0, width - priceScaleWidth);
    if (x == null || x < 0 || x > plotRight) {
      loadOlderLine.classList.add("hidden");
      loadOlderBtn.classList.add("hidden");
      return;
    }
    const timeScaleHeight = chart.timeScale().height() || 0;
    loadOlderLine.style.left = `${Math.round(x)}px`;
    loadOlderLine.style.bottom = `${timeScaleHeight}px`;
    const btnX = Math.max(14, Math.min(Math.round(x), Math.max(14, plotRight)));
    loadOlderBtn.style.left = `${btnX}px`;
    loadOlderLine.classList.remove("hidden");
    loadOlderBtn.classList.remove("hidden");
  }

  async function fetchOlderPage(before, limit = CHART_PAGE_SIZE) {
    const data = await fetchJson(
      `/api/bars?symbol=${encodeURIComponent(state.symbol)}&interval=${encodeURIComponent(state.interval)}&limit=${limit}&before=${before}&metric=${encodeURIComponent(state.volumeMetric)}`
    );
    return {
      bars: (data.bars || []).filter((b) => b.time < before),
      markers: data.vpa_markers || [],
    };
  }

  function prependOlderBars(olderBars, olderMarkers) {
    state.bars = [...olderBars, ...state.bars];
    state.markers = [...olderMarkers, ...state.markers].sort(
      (a, b) => a.time - b.time
    );
    state.barMap = new Map(state.bars.map((b) => [b.time, b]));
  }

  // 記住目前畫面看的時間（中心點與可見根數；有選取 K 棒時以該根為中心），
  // 切換週期或代號重新載入後回到同一時間附近，而不是拉回最新。
  function captureViewAnchor() {
    if (!state.bars.length) return null;
    let count = 160;
    const logical = chart.timeScale().getVisibleLogicalRange();
    if (logical && logical.to > logical.from) {
      count = Math.round(logical.to - logical.from);
    }
    if (state.selectedBarTime != null && state.barMap.has(state.selectedBarTime)) {
      return { time: state.selectedBarTime, count };
    }
    const range = chart.timeScale().getVisibleRange();
    if (
      !range ||
      typeof range.from !== "number" ||
      typeof range.to !== "number" ||
      !(range.to > range.from)
    ) {
      return null;
    }
    return { time: Math.round((range.from + range.to) / 2), count };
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

  async function loadOlderBars() {
    if (state.loadingOlderBars || !state.hasOlderBars || !state.bars.length) return;
    const symbol = state.symbol;
    const interval = state.interval;
    const before = state.bars[0].time;
    const seq = ++state.olderBarsSeq;
    state.loadingOlderBars = true;
    updateLoadOlderLinePosition();
    const visibleRange = chart.timeScale().getVisibleRange();
    try {
      const older = await fetchOlderPage(before, CHART_PAGE_SIZE);
      if (
        seq !== state.olderBarsSeq ||
        state.symbol !== symbol ||
        state.interval !== interval
      ) {
        return;
      }
      if (!older.bars.length) {
        state.hasOlderBars = false;
        return;
      }
      prependOlderBars(older.bars, older.markers);
      if (older.bars.length < CHART_PAGE_SIZE) state.hasOlderBars = false;
      applyChartSeriesData();
      if (visibleRange) chart.timeScale().setVisibleRange(visibleRange);
      buildNoteStars();
      scheduleNoteStarLayout();
      scheduleVapRedraw();
    } catch (err) {
      if (
        seq === state.olderBarsSeq &&
        state.symbol === symbol &&
        state.interval === interval
      ) {
        showToast(`載入更早資料失敗: ${err.message}`);
      }
    } finally {
      if (seq === state.olderBarsSeq) state.loadingOlderBars = false;
      updateLoadOlderLinePosition();
      requestAnimationFrame(() => updateLoadOlderLinePosition());
    }
  }

  if (loadOlderBtn) {
    loadOlderBtn.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
    });
    loadOlderBtn.addEventListener("contextmenu", (event) => {
      event.stopPropagation();
    });
    loadOlderBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      loadOlderBars();
    });
  }

  // ---------------- VAP (Volume At Price) Overlay ----------------
  function computeVisibleVap(visibleBars, numBins) {
    if (!visibleBars.length) return null;

    let minPrice = Infinity;
    let maxPrice = -Infinity;
    for (const b of visibleBars) {
      if (b.low < minPrice) minPrice = b.low;
      if (b.high > maxPrice) maxPrice = b.high;
    }
    if (!Number.isFinite(minPrice) || !Number.isFinite(maxPrice) || maxPrice <= minPrice) {
      return null;
    }

    const binSize = (maxPrice - minPrice) / numBins;
    const bins = Array.from({ length: numBins }, (_, i) => ({
      low: minPrice + i * binSize,
      high: minPrice + (i + 1) * binSize,
      mid: minPrice + (i + 0.5) * binSize,
      upVol: 0,
      downVol: 0,
      totalVol: 0,
    }));

    for (const b of visibleBars) {
      const metricValue = getBarMetricValue(b);
      if (metricValue <= 0) continue;
      const startBin = Math.max(0, Math.min(numBins - 1, Math.floor((b.low - minPrice) / binSize)));
      const endBin = Math.max(0, Math.min(numBins - 1, Math.floor((b.high - minPrice) / binSize)));
      const typical = (b.high + b.low + b.close) / 3;
      const isUp = b.close >= b.open;

      // Triangular weight peaking at typical price for smoother realistic distribution
      let weightSum = 0;
      const weights = [];
      for (let i = startBin; i <= endBin; i++) {
        const dist = Math.abs(bins[i].mid - typical);
        const span = Math.max(b.high - b.low, binSize);
        const w = Math.max(0.15, 1.0 - dist / (span + binSize));
        weights.push(w);
        weightSum += w;
      }

      for (let idx = 0, i = startBin; i <= endBin; i++, idx++) {
        const alloc = metricValue * (weights[idx] / weightSum);
        if (isUp) bins[i].upVol += alloc;
        else bins[i].downVol += alloc;
        bins[i].totalVol += alloc;
      }
    }

    let maxBinVol = 0;
    let pocIdx = 0;
    let totalAllVol = 0;
    for (let i = 0; i < bins.length; i++) {
      totalAllVol += bins[i].totalVol;
      if (bins[i].totalVol > maxBinVol) {
        maxBinVol = bins[i].totalVol;
        pocIdx = i;
      }
    }
    if (maxBinVol <= 0 || totalAllVol <= 0) return null;

    // 70% Value Area expansion from POC
    let vaVol = bins[pocIdx].totalVol;
    let lo = pocIdx;
    let hi = pocIdx;
    const targetVaVol = totalAllVol * 0.7;
    while (vaVol < targetVaVol && (lo > 0 || hi < bins.length - 1)) {
      const leftVol = lo > 0 ? bins[lo - 1].totalVol : -1;
      const rightVol = hi < bins.length - 1 ? bins[hi + 1].totalVol : -1;
      if (rightVol >= leftVol) {
        hi++;
        vaVol += bins[hi].totalVol;
      } else {
        lo--;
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

  // ---------------- 價格帶選取：貢獻帳本與量區累積折線 ----------------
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
    scheduleVapRedraw();
  }

  function getVapStripMetrics(width) {
    const priceScaleWidth = chart.priceScale("right").width() || 80;
    const plotRight = Math.max(140, width - priceScaleWidth);
    const compactVap = width <= 768 || isShortLandscape();
    const maxBarWidth = Math.min(compactVap ? 140 : 220, plotRight * (compactVap ? 0.3 : 0.22));
    return { priceScaleWidth, plotRight, compactVap, maxBarWidth, stripLeft: plotRight - maxBarWidth };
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
    if (redraw) scheduleVapRedraw();
  }

  function formatBandDate(tsSec) {
    if (tsSec == null) return "--";
    if (state.interval === "5m" || state.interval === "15m" || state.interval === "60m") {
      return formatTimestamp(tsSec, state.interval, state.market);
    }
    const key = localDateKey(tsSec, state.market);
    return key ? key.replace(/-/g, "/").slice(5) : formatTimestamp(tsSec, state.interval, state.market);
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
      const metricValue = getBarMetricValue(b);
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

  // 價位帶標註字級與桌面圖例／POC 標籤同級（16px），窄螢幕收斂至 13px
  function bandLabelFontPx() {
    return chartContainer.clientWidth <= 768 || isShortLandscape()
      ? 13
      : 16;
  }

  function drawBandLabelPill(ctx, text, cx, cy, placed, alignCenter = true) {
    ctx.save();
    const fontPx = bandLabelFontPx();
    ctx.font = `600 ${fontPx}px -apple-system, sans-serif`;
    const tw = ctx.measureText(text).width;
    const w = tw + 16;
    const h = fontPx + 8;
    let x = alignCenter ? cx - w / 2 : cx;
    const maxX = Math.max(4, getVapStripMetrics(chartContainer.clientWidth).plotRight - w - 4);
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

  function drawBandPriceHighlight(ctx, band, plotRight) {
    const yTopRaw = candleSeries.priceToCoordinate(band.high);
    const yBotRaw = candleSeries.priceToCoordinate(band.low);
    if (yTopRaw == null && yBotRaw == null) return;
    const { plotH, paneTop } = getVolumePaneMetrics(chartContainer.clientHeight);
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
    const { plotH, paneTop } = getVolumePaneMetrics(chartContainer.clientHeight);
    const yBot = Math.max(0, Math.min(plotH, yBotRaw));
    ctx.save();
    const fontPx = bandLabelFontPx();
    ctx.font = `600 ${fontPx}px -apple-system, sans-serif`;
    const buyPct =
      total > 0 && buyShare != null && Number.isFinite(buyShare)
        ? Math.max(0, Math.min(100, Math.round(buyShare * 100)))
        : null;
    const totalText = formatMetricValue(total);
    const label =
      buyPct == null
        ? `總量 ${totalText}`
        : `總量 ${totalText}（買 ${buyPct}%，${formatMetricValue(total * (buyPct / 100))}）`;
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
    const y0 = volumeSeries.priceToCoordinate(0);
    // 進帳段直接以估算高度畫到量柱本體的對應位置，不再設高度上限：
    // 95% 上限原本是配合漲跌紅綠滿根染色（看起來像實測同向全量），改量能
    // 等級色與同色亮暗兩階後，進帳比例由亮暗界線表達，畫滿整根即代表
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
          ? `${shareText} · ${formatMetricValue(me.contrib)}`
          : shareText;
        // 旗標橫向錯位到量柱旁邊（預設靠右、靠右緣放不下改靠左），避免放大後的
        // 藥丸居中壓住該量柱頂端；仍在量區頂端列，虛線改連柱頂到藥丸下緣最近角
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
    const local = computeVisibleVap([bar], state.vapBins);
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
    if (hadSelection) {
      setLegendInspecting(false);
      updateLegend(legendDefaultBar());
    }
    if (redraw) scheduleVapRedraw();
  }

  async function requestSelectedBarVap(bar) {
    const seq = ++state.selectedVapSeq;
    state.selectedVap = null;
    state.selectedVapLoading = true;
    state.selectedVapBinIdx = null;
    lastRenderedVapSnapIdx = null;
    scheduleVapRedraw();
    const url = `/api/vap/bar?symbol=${encodeURIComponent(
      state.symbol
    )}&interval=${encodeURIComponent(state.interval)}&time=${bar.time}&bins=${state.vapBins}&metric=${encodeURIComponent(state.volumeMetric)}`;
    try {
      const data = await fetchJson(url, { cache: "no-store" });
      if (seq !== state.selectedVapSeq || state.selectedBarTime !== bar.time) return;
      state.selectedVap = data;
      state.selectedVapLoading = false;
      scheduleVapRedraw();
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
        setLegendInspecting(false);
        updateLegend(legendDefaultBar());
        scheduleVapRedraw();
        showToast("此 K 棒沒有可用的分價量");
        return;
      }
      state.selectedVap = local;
      state.selectedVapLoading = false;
      scheduleVapRedraw();
    }
  }

  function toggleBarVapAt(idx) {
    if (!state.showVap) return;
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

  let vapRaf = null;
  function scheduleVapRedraw() {
    if (vapRaf) cancelAnimationFrame(vapRaf);
    vapRaf = requestAnimationFrame(drawVap);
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
    if (!state.showVap || state.selectedBarTime == null) return false;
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
    scheduleVapRedraw();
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
    ctx.font = `400 ${Math.max(11, fontSize)}px -apple-system, "Trebuchet MS", Roboto, Ubuntu, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(formatPrice(price), plotRight + axisW / 2, labelY + labelH / 2 + 0.5);
    ctx.restore();
  }

  function drawSelectedBarVap(ctx, opts) {
    const { width, height, plotRight, priceScaleWidth, compactVap, maxBarWidth, palette, selBar } = opts;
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
    const panelPad = compactVap ? 6 : 8;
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
            fontSize: chartFontSize(),
          });
        }
      }
      ctx.restore();
    }

    const dateText = formatTimestamp(selBar.time, state.interval, state.market);
    const readoutRight = priceScaleWidth + (compactVap ? 8 : 12);
    vapReadout.classList.remove("hidden");
    vapReadout.classList.add("vap-selected");
    vapReadout.style.right = `${readoutRight}px`;
    vapReadout.style.maxWidth = `calc(100% - ${readoutRight + 10}px)`;
    if (selVap) {
      const sourceTag = selVap.source === "ohlc" ? "（單根估算）" : "";
      let binInfo = "";
      if (snapInfo) {
        const bin = snapInfo.bin;
        const volText = formatMetricValue(bin.totalVol, selVap.metric || state.volumeMetric);
        if (selVap.source === "ohlc") {
          binInfo = ` · <span class="vap-bin-info">${volText}（單根估算）</span>`;
        } else {
          const buyPct =
            bin.totalVol > 0
              ? Math.max(0, Math.min(100, Math.round((bin.upVol / bin.totalVol) * 100)))
              : 0;
          binInfo = ` · <span class="vap-bin-info">${volText}（買 ${buyPct}%）</span>`;
        }
      }
      vapReadout.innerHTML = `
        <span class="vap-sel-label">${dateText} 分價量${sourceTag}</span>
        · <span style="color:#f59e0b;font-weight:600">POC ${formatPrice(selVap.pocPrice)}</span>
        · VA70% [${formatPrice(selVap.valPrice)} - ${formatPrice(selVap.vahPrice)}]${binInfo}
      `;
    } else {
      vapReadout.innerHTML = `<span class="vap-sel-label">${dateText} 分價量</span> · 計算中…`;
    }
  }

  function drawVap() {
    const dpr = window.devicePixelRatio || 1;
    const width = chartContainer.clientWidth;
    const height = chartContainer.clientHeight;
    if (vapCanvas.width !== Math.floor(width * dpr) || vapCanvas.height !== Math.floor(height * dpr)) {
      vapCanvas.width = Math.floor(width * dpr);
      vapCanvas.height = Math.floor(height * dpr);
      vapCanvas.style.width = `${width}px`;
      vapCanvas.style.height = `${height}px`;
    }

    vapCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    vapCtx.clearRect(0, 0, width, height);

    if (state.bars.length === 0) {
      vapReadout.classList.add("hidden");
      return;
    }

    const logicalRange = chart.timeScale().getVisibleLogicalRange();
    if (!logicalRange) return;

    const fromIdx = Math.max(0, Math.floor(logicalRange.from));
    const toIdx = Math.min(state.bars.length - 1, Math.ceil(logicalRange.to));
    if (toIdx < fromIdx) return;

    const visibleBars = state.bars.slice(fromIdx, toIdx + 1);
    // 無資料標示是資料狀態提示，不隨 VAP 開關隱藏，先畫再走原本流程
    drawMetricMissingOverlay(vapCtx, width, height);
    if (!state.showVap) {
      vapReadout.classList.add("hidden");
      return;
    }
    const vap = computeVisibleVap(visibleBars, state.vapBins);
    const selBar =
      state.selectedBarTime != null ? state.barMap.get(state.selectedBarTime) : null;
    if (!vap && !selBar) {
      vapReadout.classList.add("hidden");
      return;
    }

    const { priceScaleWidth, plotRight, compactVap, maxBarWidth } = getVapStripMetrics(width);
    const palette = getPalette();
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
      compactVap,
      stripLeft: plotRight - maxBarWidth,
    };

    // 價位帶模式：先比照單根分價量選取壓一層半透明黑遮罩，VAP、價位帶標示、進帳量柱與累積折線隨後逐一重畫在遮罩之上（座標軸不受影響）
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
      // Draw horizontal price profile bars anchored to the right side of plot area
      for (const bin of vap.bins) {
        if (bin.totalVol <= 0) continue;
        const yTop = candleSeries.priceToCoordinate(bin.high);
        const yBot = candleSeries.priceToCoordinate(bin.low);
        if (yTop == null || yBot == null) continue;

        const topPx = Math.min(yTop, yBot);
        const barH = Math.max(1.5, Math.abs(yBot - yTop) - 1);
        const totalW = (bin.totalVol / vap.maxBinVol) * maxBarWidth;
        const upW = (bin.upVol / bin.totalVol) * totalW;
        const downW = totalW - upW;
        if (bandLedger && state.bandSelection) {
          const inBand =
            bin.high > state.bandSelection.low && bin.low < state.bandSelection.high;
          vapCtx.globalAlpha = inBand ? 1 : 0.35;
        } else {
          vapCtx.globalAlpha = 1;
        }

        // Up volume segment (rightmost) and Down volume segment (adjacent left)
        vapCtx.fillStyle = palette.upVap;
        vapCtx.fillRect(plotRight - upW, topPx, upW, barH);

        vapCtx.fillStyle = palette.downVap;
        vapCtx.fillRect(plotRight - totalW, topPx, downW, barH);
      }

      vapCtx.globalAlpha = 1;

      // Draw VAH / VAL dashed lines
      const yVah = candleSeries.priceToCoordinate(vap.vahPrice);
      const yVal = candleSeries.priceToCoordinate(vap.valPrice);
      vapCtx.save();
      vapCtx.setLineDash([4, 4]);
      vapCtx.strokeStyle = "rgba(148, 163, 184, 0.45)";
      vapCtx.lineWidth = 1;
      for (const yLine of [yVah, yVal]) {
        if (yLine != null) {
          vapCtx.beginPath();
          vapCtx.moveTo(plotRight - maxBarWidth * 1.25, yLine);
          vapCtx.lineTo(plotRight, yLine);
          vapCtx.stroke();
        }
      }

      // Draw POC golden dashed line across the chart
      const yPoc = candleSeries.priceToCoordinate(vap.pocPrice);
      if (yPoc != null) {
        vapCtx.setLineDash([6, 4]);
        vapCtx.strokeStyle = "#f59e0b";
        vapCtx.lineWidth = 1.5;
        vapCtx.beginPath();
        vapCtx.moveTo(0, yPoc);
        vapCtx.lineTo(plotRight, yPoc);
        vapCtx.stroke();

        vapCtx.fillStyle = "#f59e0b";
        vapCtx.font = `${compactVap ? "600 12px" : "600 16px"} -apple-system, sans-serif`;
        vapCtx.textAlign = "right";
        vapCtx.fillText(`POC ${formatPrice(vap.pocPrice)}`, plotRight - 10, yPoc - 6);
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
        palette,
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
        compactVap,
        maxBarWidth,
        palette,
        selBar,
      });
      return;
    }

    setCrosshairHorzHidden(false);
    const readoutRight = priceScaleWidth + (compactVap ? 8 : 12);
    vapReadout.classList.remove("hidden");
    vapReadout.classList.remove("vap-selected");
    vapReadout.style.right = `${readoutRight}px`;
    vapReadout.style.maxWidth = `calc(100% - ${readoutRight + 10}px)`;
    vapReadout.innerHTML = `
      <span style="color:#f59e0b;font-weight:600">POC ${formatPrice(vap.pocPrice)}</span>
      · VA70% [${formatPrice(vap.valPrice)} - ${formatPrice(vap.vahPrice)}]
    `;
  }

  // ---------------- 投資筆記：圖示、Markdown 預覽、右鍵選單 ----------------
  const NOTE_TZ = { TW: "Asia/Taipei", US: "America/New_York" };
  const noteDateKeyFormatters = new Map();
  const noteDateLabelFormatter = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  });
  const noteDateShortFormatter = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "UTC",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  });

  let noteStarItems = [];
  let noteStarRaf = null;
  let notePreviewHideTimer = null;
  let notePreviewMetas = null;
  let noteMenuTarget = null;
  let noteNotesChannel = null;
  let noteRefreshTimer = null;
  let lastNoteRefreshAt = 0;

  function localDateKey(tsSec, market = state.market) {
    const tz = NOTE_TZ[market] || NOTE_TZ.US;
    let fmt = noteDateKeyFormatters.get(tz);
    if (!fmt) {
      fmt = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      noteDateKeyFormatters.set(tz, fmt);
    }
    const parts = fmt.formatToParts(new Date(tsSec * 1000));
    const pick = (type) => {
      const part = parts.find((p) => p.type === type);
      return part ? part.value : "";
    };
    return `${pick("year")}-${pick("month")}-${pick("day")}`;
  }

  function todayDateKey(market = state.market) {
    return localDateKey(Date.now() / 1000, market);
  }

  function parseNoteDate(dateStr) {
    const [year, month, day] = String(dateStr || "").split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day, 12));
  }

  function formatNoteDate(dateStr) {
    if (!dateStr) return "";
    return noteDateLabelFormatter.format(parseNoteDate(dateStr));
  }

  function formatNoteDateShort(dateStr) {
    if (!dateStr) return "";
    return noteDateShortFormatter.format(parseNoteDate(dateStr));
  }

  // ---------------- 時間區間定位：日曆＋文字輸入對話框與主圖跳轉 ----------------
  // 語法解析與筆記頁共用 chart-range.js（以全域 VpaChartRange 取用，模組延遲
  // 載入完成前若有人點按鈕，日期欄位仍可用下面的本地驗證兜底）。
  const CHART_RANGE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function isChartRangeDateValue(value) {
    if (!CHART_RANGE_DATE_RE.test(value || "")) return false;
    const [year, month, day] = value.split("-").map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return (
      parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month - 1 &&
      parsed.getUTCDate() === day
    );
  }

  function shiftChartRangeMonths(iso, months) {
    const [year, month, day] = String(iso || "").split("-").map(Number);
    const target = new Date(Date.UTC(year, month - 1 + months, 1));
    const daysInMonth = new Date(
      Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)
    ).getUTCDate();
    const clampedDay = Math.min(day, daysInMonth);
    return `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
  }

  function chartRangeDayNumber(dateKey) {
    const [year, month, day] = String(dateKey || "").split("-").map(Number);
    return Date.UTC(year, month - 1, day) / 86400000;
  }

  function effectiveMainChartRange() {
    const textValue = chartRangeText ? chartRangeText.value.trim() : "";
    if (textValue) {
      const api = window.VpaChartRange;
      if (!api) return { error: "區間解析元件尚未載入，請重新整理頁面再試" };
      const parsed = api.parseChartRangeText(textValue);
      if (!parsed) {
        return {
          error: "文字無法解析，請輸入如 2024-04-24~2025-07-18（也接受 [2024/04/24-2025/07/18]）",
        };
      }
      return { from: parsed.from, to: parsed.to };
    }
    const from = chartRangeFrom ? chartRangeFrom.value : "";
    const to = chartRangeTo ? chartRangeTo.value : "";
    if (!from || !to) return { error: "請用日曆選起訖日期，或在文字欄輸入區間" };
    if (!isChartRangeDateValue(from) || !isChartRangeDateValue(to)) {
      return { error: "日期不正確（可能不存在，如 2 月 30 日）" };
    }
    if (from > to) return { error: "起始日期必須早於或等於結束日期" };
    return { from, to };
  }

  function refreshMainChartRangePreview() {
    if (!chartRangePreview) return;
    const eff = effectiveMainChartRange();
    chartRangeError.textContent = eff.error || "";
    if (!eff.from) {
      chartRangePreview.textContent = "尚未選定區間";
      chartRangePreview.classList.add("is-empty");
      return;
    }
    chartRangePreview.classList.remove("is-empty");
    chartRangePreview.textContent = `將定位：${eff.from} ~ ${eff.to}`;
  }

  function syncMainRangeTextFromDates() {
    const from = chartRangeFrom.value;
    const to = chartRangeTo.value;
    if (CHART_RANGE_DATE_RE.test(from) && CHART_RANGE_DATE_RE.test(to)) {
      chartRangeText.value = `${from}~${to}`;
    }
    refreshMainChartRangePreview();
  }

  function syncMainRangeDatesFromText() {
    const api = window.VpaChartRange;
    const parsed = api ? api.parseChartRangeText(chartRangeText.value) : null;
    if (parsed) {
      chartRangeFrom.value = parsed.from;
      chartRangeTo.value = parsed.to;
    }
    refreshMainChartRangePreview();
  }

  function openMainChartRangeDialog() {
    if (!chartRangeDialog || !chartRangeBackdrop) return;
    chartRangeReturnFocus = document.activeElement;
    hideNotePreview();
    hideNoteMenu();
    const endISO = state.bars.length
      ? localDateKey(state.bars[state.bars.length - 1].time)
      : todayDateKey();
    chartRangeFrom.value = shiftChartRangeMonths(endISO, -3);
    chartRangeTo.value = endISO;
    chartRangeText.value = `${chartRangeFrom.value}~${endISO}`;
    chartRangeError.textContent = "";
    chartRangeBackdrop.classList.remove("hidden");
    chartRangeDialog.classList.remove("hidden");
    refreshMainChartRangePreview();
    chartRangeFrom.focus();
  }

  function closeMainChartRangeDialog() {
    if (chartRangeBackdrop) chartRangeBackdrop.classList.add("hidden");
    if (chartRangeDialog) chartRangeDialog.classList.add("hidden");
    const target = chartRangeReturnFocus;
    chartRangeReturnFocus = null;
    if (target && typeof target.focus === "function") {
      try {
        target.focus();
      } catch (_) {}
    }
  }

  async function jumpMainChartToRange(fromKey, toKey) {
    if (!isChartRangeDateValue(fromKey) || !isChartRangeDateValue(toKey) || fromKey > toKey) {
      showToast(`區間無效：${fromKey} ~ ${toKey}`);
      return false;
    }
    if (!state.bars.length) {
      showToast("尚未載入線圖資料");
      return false;
    }
    const symbol = state.symbol;
    const interval = state.interval;
    const seq = ++state.olderBarsSeq;
    state.loadingOlderBars = true;
    try {
      let pages = 0;
      while (
        pages < 12 &&
        state.hasOlderBars &&
        state.bars.length &&
        localDateKey(state.bars[0].time) > fromKey
      ) {
        const before = state.bars[0].time;
        let older;
        try {
          older = await fetchOlderPage(before, 3000);
        } catch (_) {
          break;
        }
        if (seq !== state.olderBarsSeq || state.symbol !== symbol || state.interval !== interval) {
          return false;
        }
        if (!older.bars.length) {
          state.hasOlderBars = false;
          break;
        }
        prependOlderBars(older.bars, older.markers);
        if (older.bars.length < 3000) state.hasOlderBars = false;
        pages += 1;
      }
    } finally {
      if (seq === state.olderBarsSeq) state.loadingOlderBars = false;
    }
    if (seq !== state.olderBarsSeq || state.symbol !== symbol || state.interval !== interval) {
      return false;
    }

    applyChartSeriesData();
    const bars = state.bars;
    const dateKeyAt = (idx) => localDateKey(bars[idx].time);
    let fromIdx = bars.length;
    {
      let lo = 0;
      let hi = bars.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (dateKeyAt(mid) >= fromKey) {
          fromIdx = mid;
          hi = mid - 1;
        } else lo = mid + 1;
      }
    }
    let toIdx = -1;
    {
      let lo = 0;
      let hi = bars.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (dateKeyAt(mid) <= toKey) {
          toIdx = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
    }
    if (fromIdx >= bars.length || toIdx < 0) {
      showToast(
        `此區間沒有 ${symbol} 的 K 棒資料（已載入 ${dateKeyAt(0)} ~ ${dateKeyAt(bars.length - 1)}）`
      );
      updateLoadOlderLinePosition();
      return false;
    }
    if (toIdx < fromIdx) {
      const midDay = (chartRangeDayNumber(fromKey) + chartRangeDayNumber(toKey)) / 2;
      const prevDist = Math.abs(chartRangeDayNumber(dateKeyAt(toIdx)) - midDay);
      const nextDist = Math.abs(chartRangeDayNumber(dateKeyAt(fromIdx)) - midDay);
      const nearest = nextDist < prevDist ? fromIdx : toIdx;
      fromIdx = toIdx = nearest;
    }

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
      if (winTo >= bars.length) {
        winFrom -= winTo - (bars.length - 1);
        winTo = bars.length - 1;
        winFrom = Math.max(0, winFrom);
      }
    }
    clearBarSelection(false);
    clearBandSelection(false);
    // 邏輯範圍兩端直接用窗口首尾 K 棒的索引：可見邏輯範圍含兩端 K 棒本身，
    // 右端再加一會多露一根完整的，區間外的前後各根都不露
    chart.timeScale().setVisibleLogicalRange({ from: winFrom, to: winTo });
    buildNoteStars();
    scheduleNoteStarLayout();
    scheduleVapRedraw();
    updateLoadOlderLinePosition();
    requestAnimationFrame(() => updateLoadOlderLinePosition());

    const actualFrom = dateKeyAt(fromIdx);
    const actualTo = dateKeyAt(toIdx);
    showToast(
      actualFrom !== fromKey || actualTo !== toKey
        ? `已定位到 ${actualFrom} ~ ${actualTo}（指定區間無交易日或超出資料範圍，已就近夾擠）`
        : `已定位到 ${fromKey} ~ ${toKey}`
    );
    return true;
  }

  function applyMainChartRangeDialog() {
    const eff = effectiveMainChartRange();
    if (eff.error) {
      chartRangeError.textContent = eff.error;
      (chartRangeText.value.trim() ? chartRangeText : chartRangeFrom).focus();
      return;
    }
    closeMainChartRangeDialog();
    jumpMainChartToRange(eff.from, eff.to);
  }

  async function copyMainChartRangeText() {
    const eff = effectiveMainChartRange();
    if (eff.error) {
      chartRangeError.textContent = eff.error;
      (chartRangeText.value.trim() ? chartRangeText : chartRangeFrom).focus();
      return;
    }
    const api = window.VpaChartRange;
    const token =
      (api && api.formatChartRangeToken(eff.from, eff.to, "bare")) ||
      `[${eff.from}~${eff.to}]`;
    try {
      await navigator.clipboard.writeText(token);
      showToast(`已複製 ${token}，可貼進投資筆記當定位標記`);
    } catch (_) {
      showToast("複製失敗，請手動選取區間文字複製");
    }
  }

  // 筆記 Hover 預覽裡的有效區間（簡潔／Wiki 寫法）包成可點連結；正式 Markdown
  // 連結本來就是 <a>，只補上 class 與定位用的 data 屬性。解析規則與筆記頁相同。
  function decorateChartRangeLinksInPreview(root) {
    const api = window.VpaChartRange;
    if (!api || !root) return;
    root.querySelectorAll('a[href^="#vpa-chart"]').forEach((anchor) => {
      const parsed = api.parseChartRangeHref(anchor.getAttribute("href") || "");
      if (!parsed) return;
      anchor.classList.add("note-chart-range");
      anchor.dataset.chartFrom = parsed.from;
      anchor.dataset.chartTo = parsed.to;
      anchor.title = `定位主圖到 ${parsed.from} ~ ${parsed.to}`;
    });

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    const textNodes = [];
    let node;
    while ((node = walker.nextNode())) textNodes.push(node);
    for (const textNode of textNodes) {
      const parent = textNode.parentElement;
      if (!parent || parent.closest("a, code, pre")) continue;
      const text = textNode.nodeValue || "";
      const tokens = api
        .findChartRangeTokens(text)
        .filter((token) => token.kind !== "markdown");
      if (!tokens.length) continue;
      const frag = document.createDocumentFragment();
      let cursor = 0;
      for (const token of tokens) {
        if (token.index > cursor) {
          frag.append(document.createTextNode(text.slice(cursor, token.index)));
        }
        const anchor = document.createElement("a");
        anchor.className = "note-chart-range";
        anchor.href = api.chartRangeHref(token.from, token.to);
        anchor.dataset.chartFrom = token.from;
        anchor.dataset.chartTo = token.to;
        anchor.title = `定位主圖到 ${token.from} ~ ${token.to}`;
        anchor.textContent = text.slice(token.index, token.end);
        frag.append(anchor);
        cursor = token.end;
      }
      if (cursor < text.length) {
        frag.append(document.createTextNode(text.slice(cursor)));
      }
      textNode.parentNode.replaceChild(frag, textNode);
    }
  }

  if (btnChartRange) {
    btnChartRange.addEventListener("click", openMainChartRangeDialog);
  }
  if (chartRangeDialog) {
    const onRangeDateInput = () => {
      if (
        CHART_RANGE_DATE_RE.test(chartRangeFrom.value) &&
        CHART_RANGE_DATE_RE.test(chartRangeTo.value)
      ) {
        syncMainRangeTextFromDates();
      } else {
        refreshMainChartRangePreview();
      }
    };
    chartRangeFrom.addEventListener("input", onRangeDateInput);
    chartRangeFrom.addEventListener("change", onRangeDateInput);
    chartRangeTo.addEventListener("input", onRangeDateInput);
    chartRangeTo.addEventListener("change", onRangeDateInput);
    chartRangeText.addEventListener("input", syncMainRangeDatesFromText);
    chartRangeText.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        applyMainChartRangeDialog();
      }
    });
    if (chartRangePresets) {
      chartRangePresets.addEventListener("click", (event) => {
        const btn = event.target.closest("button[data-preset]");
        if (!btn) return;
        const endISO = state.bars.length
          ? localDateKey(state.bars[state.bars.length - 1].time)
          : todayDateKey();
        let fromISO = endISO;
        if (btn.dataset.preset === "1m") fromISO = shiftChartRangeMonths(endISO, -1);
        else if (btn.dataset.preset === "3m") fromISO = shiftChartRangeMonths(endISO, -3);
        else if (btn.dataset.preset === "6m") fromISO = shiftChartRangeMonths(endISO, -6);
        else if (btn.dataset.preset === "ytd") fromISO = `${endISO.slice(0, 4)}-01-01`;
        chartRangeFrom.value = fromISO;
        chartRangeTo.value = endISO;
        syncMainRangeTextFromDates();
      });
    }
    chartRangeApply.addEventListener("click", applyMainChartRangeDialog);
    chartRangeCopy.addEventListener("click", copyMainChartRangeText);
    chartRangeCancel.addEventListener("click", closeMainChartRangeDialog);
    chartRangeClose.addEventListener("click", closeMainChartRangeDialog);
    chartRangeBackdrop.addEventListener("click", closeMainChartRangeDialog);
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (chartRangeDialog.classList.contains("hidden")) return;
      event.stopImmediatePropagation();
      closeMainChartRangeDialog();
    });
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

  // 主畫面目前可見的時間窗（週期與可見起訖 K 棒的時間及小數格位），
  // 開啟投資筆記時原樣帶到筆記頁右側線圖，讓筆記頁一打開就停在當下
  // 分析的同一個時間範圍與 K 棒週期，而不是回到最近資料的置中視窗。
  function captureVisibleWindowForNote() {
    if (!state.bars.length) return null;
    const logical = chart.timeScale().getVisibleLogicalRange();
    if (!logical || !(logical.to > logical.from)) return null;
    const fromIdx = Math.max(0, Math.min(state.bars.length - 1, Math.floor(logical.from)));
    const toIdx = Math.max(0, Math.min(state.bars.length - 1, Math.ceil(logical.to)));
    if (toIdx <= fromIdx) return null;
    return {
      from: state.bars[fromIdx].time,
      to: state.bars[toIdx].time,
      fromFrac: logical.from - fromIdx,
      toFrac: logical.to - toIdx,
    };
  }

  function noteEditorUrl(symbol, date, market = state.market) {
    const namePart =
      state.name && state.name !== symbol
        ? `&name=${encodeURIComponent(state.name)}`
        : "";
    const win = captureVisibleWindowForNote();
    const winPart = win
      ? `&tf=${encodeURIComponent(state.interval)}&winFrom=${win.from}&winTo=${win.to}&winFromFrac=${win.fromFrac.toFixed(4)}&winToFrac=${win.toFrac.toFixed(4)}`
      : "";
    return `/note?symbol=${encodeURIComponent(symbol)}&date=${encodeURIComponent(
      date
    )}&market=${encodeURIComponent(market)}${namePart}${winPart}`;
  }

  function openInNewTab(url) {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.target = "_blank";
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }

  function notePreviewAllowed() {
    return !isMobileLayout() && !isCoarsePointer();
  }

  // 把有效的時間區間 token 先換成 HTML 連結再交給 marked：否則簡潔寫法
  // [起~訖] 裡的 ~ 會被 GFM 刪除線規則誤配（文內只要再出現一個 ~ 就會把
  // token 切成兩半，在 GitHub 等渲染器上同樣會發生）。圍欄程式碼區塊跳過，
  // 行內程式碼已由 findChartRangeTokens 排除；標準 Markdown 連結寫法一併換成
  // 同一種錨點（標籤裡的 ~ 同樣編碼），文內就不會有有效的 ~ 參與誤配。
  function linkifyChartRangeTokens(markdown) {
    const api = window.VpaChartRange;
    if (!api) return markdown;
    const escapeLabel = (value) =>
      String(value)
        .replace(/[&<>"']/g, (ch) =>
          ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])
        )
        .replace(/~/g, "&#126;");
    let inFence = false;
    return String(markdown || "")
      .split("\n")
      .map((line) => {
        if (/^[ \t]{0,3}(`{3,}|~{3,})/.test(line)) {
          inFence = !inFence;
          return line;
        }
        if (inFence) return line;
        const tokens = api.findChartRangeTokens(line);
        if (!tokens.length) return line;
        let out = "";
        let cursor = 0;
        for (const token of tokens) {
          out += line.slice(cursor, token.index);
          const rawLabel =
            token.kind === "markdown" ? token.label : line.slice(token.index, token.end);
          const label = escapeLabel(rawLabel);
          out += `<a href="${api.chartRangeHref(token.from, token.to)}" class="note-chart-range" data-chart-from="${token.from}" data-chart-to="${token.to}">${label}</a>`;
          cursor = token.end;
        }
        out += line.slice(cursor);
        return out;
      })
      .join("\n");
  }

  function renderMarkdownSafe(markdown) {
    const text = String(markdown || "");
    if (window.marked && typeof window.marked.parse === "function") {
      try {
        const html = window.marked.parse(linkifyChartRangeTokens(text), {
          gfm: true,
          breaks: true,
        });
        if (window.DOMPurify) {
          return window.DOMPurify.sanitize(html, {
            FORBID_TAGS: ["style", "iframe", "form", "input", "button", "textarea", "select", "img"],
            FORBID_ATTR: ["style"],
          });
        }
        return html;
      } catch (_) {
        // fall through to plain text
      }
    }
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML.replace(/\r?\n/g, "<br>");
  }

  function clearNoteStars() {
    noteStarItems = [];
    if (noteStarsLayer) noteStarsLayer.innerHTML = "";
    hideNotePreview();
  }

  function buildNoteStars() {
    clearNoteStars();
    if (!state.showNotes || !state.notes.length || !state.bars.length) return;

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
        barKeyToIdx.set(notePeriodKey(localDateKey(bar.time), interval), idx);
      });
      for (const meta of state.notes) {
        addMeta(barKeyToIdx.get(notePeriodKey(meta.date, interval)), meta);
      }
    } else {
      const dateToIdx = new Map();
      state.bars.forEach((bar, idx) => {
        dateToIdx.set(localDateKey(bar.time), idx);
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

      const starEl = document.createElement("a");
      starEl.className = "note-star";
      starEl.href = noteEditorUrl(state.symbol, latest.date);
      starEl.target = "_blank";
      starEl.rel = "noopener";
      starEl.dataset.date = latest.date;
      starEl.dataset.idx = String(group.idx);
      starEl.title =
        metas.length > 1
          ? `${formatNoteDate(metas[0].date)} 起共 ${metas.length} 篇投資筆記`
          : `${formatNoteDate(latest.date)} 投資筆記`;
      starEl.setAttribute(
        "aria-label",
        `${formatNoteDate(latest.date)} 投資筆記，${metas.length} 篇`
      );

      const glyph = document.createElement("span");
      glyph.className = "note-star-glyph";
      glyph.textContent = latest.emoji || "✏️";
      starEl.append(glyph);

      if (metas.length > 1) {
        const count = document.createElement("span");
        count.className = "note-star-count";
        count.textContent = String(metas.length);
        starEl.append(count);
      }

      starEl.addEventListener("mouseenter", () => showNotePreview(starEl, metas));
      starEl.addEventListener("mouseleave", () => scheduleHideNotePreview());
      starEl.addEventListener("focus", () => {
        if (notePreviewAllowed()) showNotePreview(starEl, metas);
      });
      starEl.addEventListener("blur", () => scheduleHideNotePreview());
      starEl.addEventListener("click", () => hideNotePreview());

      noteStarsLayer.append(starEl);
      noteStarItems.push({ el: starEl, idx: group.idx, metas });
    }
    scheduleNoteStarLayout();
  }

  function positionNoteStars() {
    if (!noteStarItems.length) return;
    const width = chartContainer.clientWidth;
    const priceScaleWidth = chart.priceScale("right").width() || 0;
    const plotRight = Math.max(0, width - priceScaleWidth);
    const placements = [];

    for (const item of noteStarItems) {
      const bar = state.bars[item.idx];
      if (!bar) {
        item.el.classList.add("note-star-hidden");
        continue;
      }
      const x = chart.timeScale().timeToCoordinate(bar.time);
      const y = candleSeries.priceToCoordinate(bar.low);
      if (x == null || y == null || x < -14 || x > plotRight + 14) {
        item.el.classList.add("note-star-hidden");
        continue;
      }
      placements.push({ item, x, top: y + 14 });
    }

    // Consecutive dates are only a few pixels apart when zoomed out. Stagger
    // overlapping stars downwards so each one keeps its own hover target.
    placements.sort((a, b) => a.x - b.x || a.top - b.top);
    const step = isMobileLayout() || isCoarsePointer() ? 30 : 20;
    const placed = [];
    for (const placement of placements) {
      let top = placement.top;
      let guard = 0;
      while (
        guard < 6 &&
        placed.some(
          (other) =>
            Math.abs(other.x - placement.x) < 16 &&
            Math.abs(other.top - top) < step - 1
        )
      ) {
        top += step;
        guard += 1;
      }
      if (guard >= 6) {
        placement.item.el.classList.add("note-star-hidden");
        continue;
      }
      placement.item.el.classList.remove("note-star-hidden");
      placement.item.el.style.left = `${Math.round(placement.x)}px`;
      placement.item.el.style.top = `${Math.round(top)}px`;
      placed.push({ x: placement.x, top });
    }
  }

  function scheduleNoteStarLayout() {
    if (noteStarRaf) return;
    noteStarRaf = requestAnimationFrame(() => {
      noteStarRaf = null;
      positionNoteStars();
    });
  }

  function cancelHideNotePreview() {
    clearTimeout(notePreviewHideTimer);
    notePreviewHideTimer = null;
  }

  function scheduleHideNotePreview(delay = 220) {
    cancelHideNotePreview();
    notePreviewHideTimer = setTimeout(hideNotePreview, delay);
  }

  function hideNotePreview() {
    cancelHideNotePreview();
    notePreviewMetas = null;
    notePreview.classList.add("hidden");
    notePreview.innerHTML = "";
  }

  function positionNotePreview(anchorEl) {
    const rect = anchorEl.getBoundingClientRect();
    const gap = 10;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const width = notePreview.offsetWidth;
    const height = notePreview.offsetHeight;

    let left = rect.right + gap;
    let top = rect.bottom + gap;

    if (left + width > viewportWidth - 8) {
      left = rect.left - width - gap;
    }
    if (top + height > viewportHeight - 8) {
      top = rect.top - height - gap;
    }
    left = Math.max(8, Math.min(viewportWidth - width - 8, left));
    top = Math.max(8, Math.min(viewportHeight - height - 8, top));

    notePreview.style.left = `${Math.round(left)}px`;
    notePreview.style.top = `${Math.round(top)}px`;
  }

  function showNotePreview(starEl, metas) {
    if (!notePreviewAllowed() || !metas || !metas.length) return;
    cancelHideNotePreview();
    hideNoteMenu();

    const sorted = metas
      .slice()
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    notePreviewMetas = sorted;
    const latest = sorted[sorted.length - 1];
    const multiple = sorted.length > 1;

    notePreview.innerHTML = "";
    const head = document.createElement("div");
    head.className = "note-preview-head";
    const symbolEl = document.createElement("span");
    symbolEl.className = "note-preview-symbol";
    symbolEl.textContent = state.symbol;
    const periodEl = document.createElement("span");
    periodEl.className = "note-preview-period";
    periodEl.textContent = multiple
      ? `${formatNoteDateShort(sorted[0].date)} 至 ${formatNoteDateShort(latest.date)}`
      : formatNoteDate(latest.date);
    head.append(symbolEl, periodEl);
    if (multiple) {
      const countEl = document.createElement("span");
      countEl.className = "note-preview-count";
      countEl.textContent = `${sorted.length} 篇`;
      head.append(countEl);
    }
    notePreview.append(head);

    const body = document.createElement("div");
    body.className = "note-preview-body";
    for (const note of sorted) {
      const noteEl = document.createElement("div");
      noteEl.className = "note-preview-note";

      const dateLink = document.createElement("a");
      dateLink.className = "note-preview-date";
      dateLink.href = noteEditorUrl(state.symbol, note.date);
      dateLink.target = "_blank";
      dateLink.rel = "noopener";
      dateLink.textContent = formatNoteDate(note.date);
      noteEl.append(dateLink);

      if (note.title) {
        const titleEl = document.createElement("span");
        titleEl.className = "note-preview-image-count";
        titleEl.textContent = note.title;
        noteEl.append(titleEl);
      }
      if (note.image_count) {
        const imageEl = document.createElement("span");
        imageEl.className = "note-preview-image-count";
        imageEl.textContent = ` · 🖼️ ${note.image_count}`;
        noteEl.append(imageEl);
      }

      const mdEl = document.createElement("div");
      mdEl.className = "note-preview-md";
      mdEl.innerHTML = renderMarkdownSafe(note.preview);
      decorateChartRangeLinksInPreview(mdEl);
      noteEl.append(mdEl);
      body.append(noteEl);
    }
    notePreview.append(body);

    const footer = document.createElement("div");
    footer.className = "note-preview-footer";
    const hintEl = document.createElement("span");
    hintEl.textContent = "點擊卡片開啟完整筆記";
    const targetEl = document.createElement("strong");
    targetEl.textContent = `${formatNoteDateShort(latest.date)} ↗`;
    footer.append(hintEl, targetEl);
    notePreview.append(footer);

    notePreview.classList.remove("hidden");
    notePreview.style.visibility = "hidden";
    notePreview.style.left = "0px";
    notePreview.style.top = "0px";
    positionNotePreview(starEl);
    notePreview.style.visibility = "";
  }

  function barIndexAtPoint(clientX, clientY) {
    if (!state.bars.length) return null;
    if (loadingOverlay && !loadingOverlay.classList.contains("hidden")) return null;
    const rect = chartContainer.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x > chartContainer.clientWidth || y > chartContainer.clientHeight) {
      return null;
    }
    const priceScaleWidth = chart.priceScale("right").width() || 0;
    const timeScaleApi = chart.timeScale();
    const timeScaleHeight =
      typeof timeScaleApi.height === "function" ? timeScaleApi.height() : 0;
    if (x > chartContainer.clientWidth - priceScaleWidth) return null;
    if (timeScaleHeight && y > chartContainer.clientHeight - timeScaleHeight) return null;

    const logical = timeScaleApi.coordinateToLogical(x);
    if (logical == null || !Number.isFinite(logical)) return null;
    const idx = Math.round(logical);
    if (idx < 0 || idx >= state.bars.length) return null;
    return idx;
  }

  function collectNoteTarget(idx) {
    const bar = state.bars[idx];
    if (!bar) return null;
    const barDate = localDateKey(bar.time);

    if (state.interval === "1w" || state.interval === "1mo") {
      const periodKey = notePeriodKey(barDate, state.interval);
      const metas = state.notes
        .filter((note) => notePeriodKey(note.date, state.interval) === periodKey)
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
      let targetDate = barDate;
      const today = todayDateKey();
      if (barDate > today) targetDate = today;
      if (metas.length) targetDate = metas[metas.length - 1].date;
      return {
        idx,
        bar,
        barDate,
        date: targetDate,
        metas,
        meta: state.notes.find((note) => note.date === targetDate) || null,
      };
    }

    const metas = state.notes
      .filter((note) => note.date === barDate)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    return {
      idx,
      bar,
      barDate,
      date: barDate,
      metas,
      meta: state.notes.find((note) => note.date === barDate) || null,
    };
  }

  function hideNoteMenu() {
    noteMenu.classList.add("hidden");
    noteMenuBackdrop.classList.add("hidden");
    noteMenuTarget = null;
    if (noteMenu.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  }

  function openNoteMenu(clientX, clientY, idx) {
    const target = collectNoteTarget(idx);
    if (!target) return false;
    hideNotePreview();
    noteMenuTarget = target;

    noteMenuTitle.textContent = formatNoteDate(target.date);
    const bits = [state.symbol];
    if (target.meta && target.meta.title) bits.push(target.meta.title);
    if (!target.meta) {
      bits.push("尚無筆記，編輯即新增");
    } else if (target.metas.length > 1) {
      const unit = state.interval === "1mo" ? "月" : "週";
      bits.push(`此${unit}共 ${target.metas.length} 篇，將操作最新一篇`);
    } else {
      bits.push("已有筆記");
    }
    noteMenuSub.textContent = bits.join(" · ");
    noteMenuEdit.disabled = false;
    noteMenuDelete.disabled = !target.meta;

    noteMenu.classList.remove("hidden");
    noteMenuBackdrop.classList.remove("hidden");
    noteMenu.style.visibility = "hidden";
    noteMenu.style.left = "0px";
    noteMenu.style.top = "0px";

    const width = noteMenu.offsetWidth;
    const height = noteMenu.offsetHeight;
    const gap = 6;
    let left = clientX + gap;
    let top = clientY + gap;
    if (left + width > window.innerWidth - 8) left = clientX - width - gap;
    if (top + height > window.innerHeight - 8) top = clientY - height - gap;
    left = Math.max(8, Math.min(window.innerWidth - width - 8, left));
    top = Math.max(8, Math.min(window.innerHeight - height - 8, top));
    noteMenu.style.left = `${Math.round(left)}px`;
    noteMenu.style.top = `${Math.round(top)}px`;
    noteMenu.style.visibility = "";
    setTimeout(() => noteMenuEdit.focus(), 0);
    return true;
  }

  async function refreshNotes(force = false) {
    if (!state.symbol) return;
    const now = Date.now();
    if (!force && now - lastNoteRefreshAt < 1500) return;
    lastNoteRefreshAt = now;
    try {
      const data = await fetchJson(`/api/notes/${encodeURIComponent(state.symbol)}`, {
        cache: "no-store",
      });
      if (data.symbol !== state.symbol) return;
      state.notes = data.notes || [];
      hideNotePreview();
      hideNoteMenu();
      buildNoteStars();
    } catch (_) {
      // A missing notes endpoint should never break chart browsing.
    }
  }

  function broadcastNotesChange(action, date) {
    try {
      if (!noteNotesChannel) {
        noteNotesChannel = new BroadcastChannel("vpa-notes");
      }
      noteNotesChannel.postMessage({
        symbol: state.symbol,
        action,
        date,
        at: Date.now(),
      });
    } catch (_) {
      // BroadcastChannel is optional (older Safari).
    }
  }

  function setNotesVisible(visible) {
    state.showNotes = !!visible;
    if (chkNotes) chkNotes.checked = state.showNotes;
    try {
      localStorage.setItem("vpa-show-notes", state.showNotes ? "1" : "0");
    } catch (_) {}
    if (!state.showNotes) {
      hideNotePreview();
      hideNoteMenu();
    }
    buildNoteStars();
  }

  function readNotesPreference() {
    let stored = null;
    try {
      stored = localStorage.getItem("vpa-show-notes");
    } catch (_) {}
    state.showNotes = stored !== "0";
    if (chkNotes) chkNotes.checked = state.showNotes;
  }

  function openNoteEditor(date) {
    openInNewTab(noteEditorUrl(state.symbol, date));
  }

  async function deleteNoteTarget() {
    const target = noteMenuTarget;
    if (!target || !target.meta) return;
    const label = `${state.symbol} ${formatNoteDate(target.date)}`;
    if (!window.confirm(`確定刪除 ${label} 的投資筆記？\n此動作無法復原。`)) return;

    noteMenuDelete.disabled = true;
    try {
      const res = await fetchJson(
        `/api/notes/${encodeURIComponent(state.symbol)}/${encodeURIComponent(
          target.date
        )}`,
        { method: "DELETE", cache: "no-store" }
      );
      if (res.deleted) {
        state.notes = res.notes || [];
        hideNoteMenu();
        buildNoteStars();
        showToast(`已刪除 ${label} 的投資筆記`);
        broadcastNotesChange("delete", target.date);
      } else {
        showToast("找不到該日筆記，已重新整理");
        await refreshNotes(true);
        hideNoteMenu();
      }
    } catch (err) {
      showToast(`刪除筆記失敗: ${err.message}`);
      noteMenuDelete.disabled = false;
    }
  }

  notePreview.addEventListener("mouseenter", cancelHideNotePreview);
  notePreview.addEventListener("mouseleave", () => scheduleHideNotePreview());
  notePreview.addEventListener("focusin", cancelHideNotePreview);
  notePreview.addEventListener("focusout", () => scheduleHideNotePreview());
  notePreview.addEventListener("click", (event) => {
    const rangeLink = event.target.closest("a.note-chart-range");
    if (rangeLink) {
      event.preventDefault();
      const from = rangeLink.dataset.chartFrom;
      const to = rangeLink.dataset.chartTo;
      hideNotePreview();
      if (from && to) jumpMainChartToRange(from, to);
      return;
    }
    if (event.target.closest("a")) return;
    if (!notePreviewMetas || !notePreviewMetas.length) return;
    const latest = notePreviewMetas[notePreviewMetas.length - 1];
    openNoteEditor(latest.date);
  });

  noteMenuEdit.addEventListener("click", () => {
    if (!noteMenuTarget) return;
    if (!state.showNotes) setNotesVisible(true);
    const date = noteMenuTarget.date;
    hideNoteMenu();
    openNoteEditor(date);
  });

  noteMenuDelete.addEventListener("click", () => {
    deleteNoteTarget();
  });

  noteMenuBackdrop.addEventListener("click", hideNoteMenu);

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      hideNoteMenu();
      hideNotePreview();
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

  window.addEventListener("resize", () => {
    hideNoteMenu();
    hideNotePreview();
  });

  chartContainer.addEventListener("contextmenu", (event) => {
    // Mobile long-press already drives the crosshair inspection gesture; only
    // a real mouse right-click should open the note menu.
    const pointerType = event.pointerType;
    if (pointerType ? pointerType !== "mouse" : isCoarsePointer()) return;
    const idx = barIndexAtPoint(event.clientX, event.clientY);
    if (idx == null) return;
    event.preventDefault();
    openNoteMenu(event.clientX, event.clientY, idx);
  });

  chartContainer.addEventListener("pointerdown", () => hideNotePreview(), {
    passive: true,
  });

  // ---------------- 點擊 K 棒高亮單根分價量（手機用雙擊） ----------------
  const DOUBLE_TAP_MS = 380;
  const DOUBLE_TAP_DIST = 48;
  const TAP_MOVE_TOLERANCE = 9;
  const TAP_MAX_MS = 650;
  let chartPointerDown = null;
  let lastChartTap = null;
  const activeChartPointers = new Set();

  function isChartTapExcluded(target) {
    return !!(target && target.closest && target.closest(".note-star, .load-older-btn, [data-tip-key]"));
  }

  chartContainer.addEventListener("pointerdown", (event) => {
    if (isChartTapExcluded(event.target)) {
      chartPointerDown = null;
      return;
    }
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
        event.pointerType || (isCoarsePointer() ? "touch" : "mouse"),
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

  // ---------------- 價格帶選取手勢（僅點在 VAP 量條本身時攔截，捕獲階段） ----------------
  let bandDrag = null;
  let lastBandTap = null;

  function getBandContext() {
    const width = chartContainer.clientWidth;
    if (lastVapContext && lastVapContext.vap && lastVapContext.width === width) {
      return lastVapContext;
    }
    const logicalRange = chart.timeScale().getVisibleLogicalRange();
    if (!logicalRange || !state.bars.length) return null;
    const fromIdx = Math.max(0, Math.floor(logicalRange.from));
    const toIdx = Math.min(state.bars.length - 1, Math.ceil(logicalRange.to));
    if (toIdx < fromIdx) return null;
    const visibleBars = state.bars.slice(fromIdx, toIdx + 1);
    const vap = computeVisibleVap(visibleBars, state.vapBins);
    if (!vap) return null;
    const metrics = getVapStripMetrics(width);
    return {
      vap,
      fromIdx,
      toIdx,
      width,
      height: chartContainer.clientHeight,
      plotRight: metrics.plotRight,
      maxBarWidth: metrics.maxBarWidth,
      compactVap: metrics.compactVap,
      stripLeft: metrics.stripLeft,
    };
  }

  function bandPointFromEvent(event) {
    const rect = chartContainer.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function bandPlotHeight() {
    const ts = chart.timeScale();
    const timeH = typeof ts.height === "function" ? ts.height() : 0;
    return Math.max(0, chartContainer.clientHeight - timeH);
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
    chartContainer.style.cursor = "";
  }

  function cancelBandDrag() {
    if (!bandDrag) return;
    state.bandSelection = bandDrag.orig;
    bandDrag = null;
    restoreChartDragOptions();
    scheduleVapRedraw();
  }

  chartContainer.addEventListener(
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
      if (!state.showVap || !state.bars.length) return;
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
      chartContainer.style.cursor = "ns-resize";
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
      scheduleVapRedraw();
    }
  });

  function endBandDrag(event, canceled) {
    if (!bandDrag || event.pointerId !== bandDrag.id) return;
    const drag = bandDrag;
    bandDrag = null;
    restoreChartDragOptions();
    if (canceled) {
      state.bandSelection = drag.orig;
      scheduleVapRedraw();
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
      scheduleVapRedraw();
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
    scheduleVapRedraw();
  }

  window.addEventListener("pointerup", (event) => endBandDrag(event, false));
  window.addEventListener("pointercancel", (event) => endBandDrag(event, true));

  chartContainer.addEventListener(
    "wheel",
    () => {
      hideNotePreview();
      hideNoteMenu();
      scheduleNoteStarLayout();
    },
    { passive: true }
  );

  chartContainer.addEventListener("pointermove", scheduleNoteStarLayout, {
    passive: true,
  });

  try {
    noteNotesChannel = new BroadcastChannel("vpa-notes");
    noteNotesChannel.addEventListener("message", (event) => {
      const data = event.data || {};
      if (data.symbol !== state.symbol) return;
      clearTimeout(noteRefreshTimer);
      noteRefreshTimer = setTimeout(() => refreshNotes(true), 450);
    });
  } catch (_) {
    noteNotesChannel = null;
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshNotes();
  });

  chart.timeScale().subscribeVisibleLogicalRangeChange(() => {
    scheduleVapRedraw();
    scheduleNoteStarLayout();
    updateLoadOlderLinePosition();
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
    updateBandFlagHover(nextPoint);
    if (state.selectedBarTime != null) scheduleVapRedraw();
    if (!hasCrosshair) {
      setLegendInspecting(false);
      updateLegend(legendDefaultBar());
      return;
    }
    const bar = state.barMap.get(param.time);
    if (bar) {
      setLegendInspecting(true);
      updateLegend(bar);
    }
  });

  const resizeObserver = new ResizeObserver(() => {
    chart.applyOptions({
      width: chartContainer.clientWidth,
      height: chartContainer.clientHeight,
    });
    scheduleVapRedraw();
    scheduleNoteStarLayout();
    updateLoadOlderLinePosition();
  });
  resizeObserver.observe(chartContainer);

  function refreshChartForViewport() {
    chart.applyOptions({
      width: chartContainer.clientWidth,
      height: chartContainer.clientHeight,
      layout: { fontSize: chartFontSize() },
      timeScale: { rightOffset: chartRightOffset() },
    });
    scheduleVapRedraw();
    scheduleNoteStarLayout();
    updateLoadOlderLinePosition();
  }

  let viewportTimer = null;
  function handleViewportChange() {
    clearTimeout(viewportTimer);
    viewportTimer = setTimeout(() => {
      closeSuggestions();
      syncSidebarForViewport();
      refreshChartForViewport();
      hideNoteMenu();
      hideNotePreview();
    }, 120);
  }

  if (typeof mqMobile.addEventListener === "function") {
    mqMobile.addEventListener("change", handleViewportChange);
  } else if (typeof mqMobile.addListener === "function") {
    mqMobile.addListener(handleViewportChange);
  }
  window.addEventListener("orientationchange", handleViewportChange);
  window.addEventListener("resize", handleViewportChange);
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", handleViewportChange);
  }

  // ---------------- Data Loading & Watchlist ----------------
  async function fetchJson(url, options) {
    const resp = await fetch(url, options);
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

  async function loadVersion() {
    try {
      const info = await fetchJson("/api/version");
      const version = (info && info.version ? String(info.version) : "").trim();
      if (!version) return;
      const label = `v${version}`;
      const name = info.name || "VPA-Observer";
      document.title = `${name} ${label} · 台美股量價看盤`;
      if (brandVersionEl) {
        brandVersionEl.textContent = label;
        brandVersionEl.title = `目前版本 ${version}`;
      }
    } catch (_) {}
  }

  function matchesTagFilters(item) {
    if (state.activeTagFilters.size === 0) return true;
    const tags = Array.isArray(item.tags) ? item.tags : [];
    if (state.activeTagFilters.has("none") && tags.length === 0) {
      return true;
    }
    return tags.some((t) => state.activeTagFilters.has(t));
  }

  // ---------------- Watchlist Drag Reorder ----------------
  // Pointer-based dragging from the ≡ handle only, so clicks on the item
  // body (load chart), tag pills and the × button keep working as before.
  // The dragged row becomes a fixed-position ghost following the pointer;
  // a placeholder in the list flow marks the drop slot and sibling rows
  // shift around it. Reordering is constrained to the same market group.
  let wlDrag = null;
  let wlDragSuppressClickUntil = 0;

  function attachWatchlistDragHandles() {
    watchlistEl.querySelectorAll(".wl-drag-handle").forEach((handle) => {
      handle.addEventListener("pointerdown", onWlDragPointerDown);
    });
  }

  function onWlDragPointerDown(e) {
    if (e.button !== 0) return;
    const itemEl = e.currentTarget.closest(".wl-item");
    if (!itemEl || wlDrag) return;
    e.preventDefault();
    const rect = itemEl.getBoundingClientRect();
    wlDrag = {
      el: itemEl,
      market: itemEl.dataset.market || "",
      symbol: itemEl.dataset.symbol || "",
      pointerId: e.pointerId,
      startY: e.clientY,
      startTop: rect.top,
      startLeft: rect.left,
      width: rect.width,
      height: rect.height,
      lastClientY: e.clientY,
      started: false,
      placeholder: null,
      originalNextSibling: itemEl.nextSibling,
      scrollTimer: null,
    };
    window.addEventListener("pointermove", onWlDragPointerMove, { passive: false });
    window.addEventListener("pointerup", onWlDragPointerUp);
    window.addEventListener("pointercancel", onWlDragPointerUp);
    window.addEventListener("keydown", onWlDragKeyDown);
  }

  function onWlDragKeyDown(e) {
    if (e.key === "Escape") finishWlDrag(true);
  }

  function startWlDragVisuals() {
    const drag = wlDrag;
    const el = drag.el;
    const placeholder = document.createElement("div");
    placeholder.className = "wl-drag-placeholder";
    placeholder.style.height = `${drag.height}px`;
    el.parentNode.insertBefore(placeholder, el);
    drag.placeholder = placeholder;
    el.classList.add("dragging");
    el.style.width = `${drag.width}px`;
    el.style.left = `${drag.startLeft}px`;
    el.style.top = `${drag.startTop}px`;
    document.body.classList.add("wl-dragging");
    drag.scrollTimer = window.setInterval(tickWlDragAutoScroll, 16);
  }

  function onWlDragPointerMove(e) {
    if (!wlDrag || e.pointerId !== wlDrag.pointerId) return;
    e.preventDefault();
    wlDrag.lastClientY = e.clientY;
    const dy = e.clientY - wlDrag.startY;
    if (!wlDrag.started) {
      if (Math.abs(dy) < 4) return;
      wlDrag.started = true;
      startWlDragVisuals();
    }
    wlDrag.el.style.top = `${wlDrag.startTop + dy}px`;
    updateWlDragPlaceholder(e.clientY);
  }

  function updateWlDragPlaceholder(clientY) {
    const drag = wlDrag;
    if (!drag || !drag.placeholder) return;
    const placeholder = drag.placeholder;
    const siblings = Array.from(watchlistEl.querySelectorAll(".wl-item")).filter(
      (node) => node !== drag.el && (node.dataset.market || "") === drag.market
    );
    if (!siblings.length) return;
    let target = null;
    for (const sib of siblings) {
      const r = sib.getBoundingClientRect();
      if (clientY < r.top + r.height / 2) {
        target = sib;
        break;
      }
    }
    if (target) {
      watchlistEl.insertBefore(placeholder, target);
    } else {
      const last = siblings[siblings.length - 1];
      watchlistEl.insertBefore(placeholder, last.nextSibling);
    }
  }

  function tickWlDragAutoScroll() {
    if (!wlDrag || !wlDrag.started) return;
    const containerRect = watchlistEl.getBoundingClientRect();
    const y = wlDrag.lastClientY;
    const edge = 48;
    const speed = 12;
    if (y < containerRect.top + edge) {
      watchlistEl.scrollTop -= speed;
    } else if (y > containerRect.bottom - edge) {
      watchlistEl.scrollTop += speed;
    } else {
      return;
    }
    updateWlDragPlaceholder(y);
  }

  function onWlDragPointerUp(e) {
    if (!wlDrag || e.pointerId !== wlDrag.pointerId) return;
    const wasStarted = wlDrag.started;
    const cancelled = e.type === "pointercancel";
    finishWlDrag(cancelled);
    if (wasStarted && !cancelled) {
      void persistWatchlistOrder();
    }
  }

  function finishWlDrag(cancelled) {
    const drag = wlDrag;
    if (!drag) return;
    wlDrag = null;
    window.removeEventListener("pointermove", onWlDragPointerMove);
    window.removeEventListener("pointerup", onWlDragPointerUp);
    window.removeEventListener("pointercancel", onWlDragPointerUp);
    window.removeEventListener("keydown", onWlDragKeyDown);
    if (drag.scrollTimer) window.clearInterval(drag.scrollTimer);
    document.body.classList.remove("wl-dragging");
    if (!drag.started) return;
    wlDragSuppressClickUntil = Date.now() + 350;
    const el = drag.el;
    el.classList.remove("dragging");
    el.style.width = "";
    el.style.left = "";
    el.style.top = "";
    if (cancelled) {
      const anchor = drag.originalNextSibling;
      if (anchor && anchor.parentNode === watchlistEl) {
        watchlistEl.insertBefore(el, anchor);
      } else if (drag.placeholder && drag.placeholder.parentNode) {
        drag.placeholder.parentNode.insertBefore(el, drag.placeholder);
      }
    } else if (drag.placeholder && drag.placeholder.parentNode) {
      drag.placeholder.parentNode.insertBefore(el, drag.placeholder);
    }
    if (drag.placeholder) drag.placeholder.remove();
  }

  async function persistWatchlistOrder() {
    const marketOf = (item) => (item.market === "TW" ? "TW" : "US");
    const visibleByMarket = { TW: [], US: [] };
    watchlistEl.querySelectorAll(".wl-item").forEach((node) => {
      const market = node.dataset.market || "";
      if (!visibleByMarket[market]) visibleByMarket[market] = [];
      visibleByMarket[market].push(node.dataset.symbol);
    });
    // Merge the visible (possibly tag-filtered) order back into the full
    // per-market order: hidden items keep their relative slots, the new
    // visible order is spliced in at the first visible item's position.
    const buildMarketOrder = (market, visibleSymbols) => {
      const full = state.watchlist
        .filter((i) => marketOf(i) === market)
        .map((i) => i.symbol);
      if (visibleSymbols.length === full.length) return visibleSymbols.slice();
      const visibleSet = new Set(visibleSymbols);
      const result = [];
      let inserted = false;
      for (const sym of full) {
        if (visibleSet.has(sym)) {
          if (!inserted) {
            result.push(...visibleSymbols);
            inserted = true;
          }
        } else {
          result.push(sym);
        }
      }
      if (!inserted && visibleSymbols.length) result.push(...visibleSymbols);
      return result;
    };
    const ordered = [
      ...buildMarketOrder("TW", visibleByMarket.TW || []),
      ...buildMarketOrder("US", visibleByMarket.US || []),
    ];
    const current = state.watchlist.map((i) => i.symbol);
    if (ordered.join("\u0000") === current.join("\u0000")) return;
    try {
      const res = await fetchJson("/api/watchlist/order", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbols: ordered }),
      });
      if (Array.isArray(res.items)) {
        state.watchlist = res.items;
      } else {
        const bySymbol = new Map(state.watchlist.map((i) => [i.symbol, i]));
        state.watchlist = ordered.map((s) => bySymbol.get(s)).filter(Boolean);
      }
      renderWatchlist();
    } catch (err) {
      showToast(`調整順序失敗: ${err.message}`);
      try {
        await loadWatchlist();
      } catch (_) {
        renderWatchlist();
      }
    }
  }

  function renderWatchlist() {
    const palette = getPalette();
    const filtered = state.watchlist.filter(matchesTagFilters);
    const twItems = filtered.filter((i) => i.market === "TW");
    const usItems = filtered.filter((i) => i.market !== "TW");

    const buildGroup = (title, items) => {
      if (!items.length) return "";
      const rows = items
        .map((item) => {
          const isActive = item.symbol === state.symbol ? "active" : "";
          const priceStr = item.last_close != null ? formatPrice(item.last_close) : "--";
          const chg = item.change_pct;
          let chgStr = "--";
          let chgColor = "#6b7280";
          if (chg != null) {
            chgStr = `${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%`;
            chgColor = chg >= 0 ? palette.up : palette.down;
          }
          const tags = Array.isArray(item.tags) ? item.tags : [];
          const isNone = tags.length === 0;
          const tagBtns = [
            { key: "none", label: "無", cls: "tag-none", active: isNone },
            { key: "red", label: "紅", cls: "tag-red", active: tags.includes("red") },
            { key: "yellow", label: "黃", cls: "tag-yellow", active: tags.includes("yellow") },
            { key: "green", label: "綠", cls: "tag-green", active: tags.includes("green") },
            { key: "blue", label: "藍", cls: "tag-blue", active: tags.includes("blue") },
          ]
            .map(
              (t) =>
                `<button type="button" class="tag-pill wl-tag-btn ${t.cls} ${t.active ? "active" : ""}" data-tag-sym="${item.symbol}" data-tag-val="${t.key}">${t.label}</button>`
            )
            .join("");

          const dragMarket = item.market === "TW" ? "TW" : "US";
          return `
            <div class="wl-item ${isActive}" data-symbol="${item.symbol}" data-market="${dragMarket}">
              <div class="wl-row-top">
                <div class="wl-left">
                  <span class="wl-symbol">${item.symbol}</span>
                  <span class="wl-name">${item.name || item.symbol}</span>
                </div>
                <div class="wl-right">
                  <div class="wl-price-col">
                    <div class="wl-price">${priceStr}</div>
                    <div class="wl-chg" style="color:${chgColor}">${chgStr}</div>
                  </div>
                  <span class="wl-drag-handle" data-drag-handle="${item.symbol}" title="拖曳調整順序" aria-label="拖曳調整 ${item.symbol} 的順序" role="button">
                    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path d="M2.5 4h11M2.5 8h11M2.5 12h11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
                  </span>
                </div>
              </div>
              <div class="wl-tags-row">${tagBtns}</div>
              <button class="wl-del" data-del="${item.symbol}" title="從觀察清單移除">×</button>
            </div>
          `;
        })
        .join("");
      return `<div class="wl-group-title">${title}</div>${rows}`;
    };

    const html = buildGroup("台股 TW", twItems) + buildGroup("美股 US", usItems);
    watchlistEl.innerHTML = html || `<div class="wl-empty">沒有符合篩選標籤的標的</div>`;

    watchlistEl.querySelectorAll(".wl-item").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (Date.now() < wlDragSuppressClickUntil) return;
        if (
          e.target.closest(".wl-del") ||
          e.target.closest(".wl-tag-btn") ||
          e.target.closest(".wl-drag-handle")
        )
          return;
        loadChart(el.dataset.symbol, state.interval);
        if (isMobileLayout()) {
          setSidebarOpen(false);
        }
      });
    });

    watchlistEl.querySelectorAll(".wl-tag-btn").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const sym = btn.dataset.tagSym;
        const tagVal = btn.dataset.tagVal;
        const item = state.watchlist.find((i) => i.symbol === sym);
        if (!item) return;

        let nextTags;
        if (tagVal === "none") {
          nextTags = [];
        } else {
          const cur = new Set(Array.isArray(item.tags) ? item.tags : []);
          if (cur.has(tagVal)) cur.delete(tagVal);
          else cur.add(tagVal);
          nextTags = Array.from(cur);
        }

        try {
          const res = await fetchJson(`/api/watchlist/${encodeURIComponent(sym)}/tags`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tags: nextTags }),
          });
          item.tags = res.item.tags;
          renderWatchlist();
        } catch (err) {
          showToast(`更新標籤失敗: ${err.message}`);
        }
      });
    });

    watchlistEl.querySelectorAll(".wl-del").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const sym = btn.dataset.del;
        const item = state.watchlist.find((i) => i.symbol === sym);
        const label = item && item.name ? `${sym} ${item.name}` : sym;
        if (
          !window.confirm(
            `確定將 ${label} 從觀察清單移除？\n移除後將停止累積每天的 5m 資料；已存入資料庫的歷史資料不會刪除。`
          )
        )
          return;
        try {
          await fetchJson(`/api/watchlist/${encodeURIComponent(sym)}`, { method: "DELETE" });
          showToast(`已移除 ${sym}`);
          await loadWatchlist();
        } catch (err) {
          showToast(`移除失敗: ${err.message}`);
        }
      });
    });

    attachWatchlistDragHandles();
  }

  async function loadWatchlist() {
    const data = await fetchJson("/api/watchlist");
    state.watchlist = data.items || [];
    renderSyncButton();
    renderWatchlist();
  }

  async function loadChart(symbol, interval) {
    const viewAnchor = captureViewAnchor();
    clearBarSelection(false);
    clearBandSelection(false);
    state.olderBarsSeq += 1;
    state.loadingOlderBars = false;
    state.hasOlderBars = false;
    updateLoadOlderLinePosition();
    lastCrosshairPoint = null;
    if (symbol !== state.symbol) state.volumeMetricUserSet = false;
    const requestedMetric = state.volumeMetricUserSet ? state.volumeMetric : null;
    setLoading(true, `載入 ${symbol} (${TF_LABELS[interval] || interval})...`);
    try {
      const metricQuery = requestedMetric
        ? `&metric=${encodeURIComponent(requestedMetric)}`
        : "";
      const data = await fetchJson(
        `/api/bars?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${CHART_PAGE_SIZE}${metricQuery}`
      );
      state.symbol = data.symbol;
      state.name = data.name;
      state.market = data.market;
      state.volumeMetric =
        data.volume_metric === "amount" || data.volume_metric === "volume"
          ? data.volume_metric
          : requestedMetric ||
            (data.symbol === "^TWII" &&
            (data.bars || []).some((b) => Number(b.amount || 0) > 0)
              ? "amount"
              : "volume");
      state.lastSyncedAt = data.last_synced_at || null;
      renderSyncButton();
      state.interval = data.interval;
      state.bars = data.bars || [];
      state.markers = data.vpa_markers || [];
      state.notes = data.notes || [];
      state.barMap = new Map(state.bars.map((b) => [b.time, b]));
      renderVolumeMetricControl();
      state.hasOlderBars = state.bars.length >= CHART_PAGE_SIZE;

      // Adjust time axis visibility for daily vs intraday
      const isIntraday = interval === "5m" || interval === "15m" || interval === "60m";
      chart.applyOptions({
        timeScale: { timeVisible: isIntraday },
      });

      // 沿用切換前畫面看的時間：若新資料還沒載入該時間，自動往前補頁
      // （單頁最大 3000 根、最多 12 頁），補不到就停在最早可用範圍。
      if (viewAnchor && state.bars.length) {
        const loadedSymbol = state.symbol;
        const loadedInterval = state.interval;
        let pages = 0;
        while (
          viewAnchor.time < state.bars[0].time &&
          state.hasOlderBars &&
          pages < 12
        ) {
          const before = state.bars[0].time;
          try {
            const older = await fetchOlderPage(before, 3000);
            if (state.symbol !== loadedSymbol || state.interval !== loadedInterval) {
              break;
            }
            if (!older.bars.length) {
              state.hasOlderBars = false;
              break;
            }
            prependOlderBars(older.bars, older.markers);
            if (older.bars.length < 3000) state.hasOlderBars = false;
          } catch (_) {
            break;
          }
          pages += 1;
        }
      }

      applyChartSeriesData();
      if (viewAnchor && state.bars.length) {
        const anchorIdx = barIndexAtOrBefore(viewAnchor.time);
        const count = Math.max(
          10,
          Math.min(viewAnchor.count || 160, state.bars.length)
        );
        let from = anchorIdx - Math.floor(count / 2);
        from = Math.max(
          0,
          Math.min(from, Math.max(0, state.bars.length - count))
        );
        chart.timeScale().setVisibleLogicalRange({ from, to: from + count });
      } else {
        chart.timeScale().fitContent();
        // Zoom to latest 160 bars if there are many bars for comfortable browsing
        if (state.bars.length > 160) {
          chart.timeScale().setVisibleLogicalRange({
            from: state.bars.length - 160,
            to: state.bars.length + 5,
          });
        }
      }
      scheduleVapRedraw();
      buildNoteStars();
      scheduleNoteStarLayout();
      updateLoadOlderLinePosition();
      requestAnimationFrame(() => updateLoadOlderLinePosition());
      renderWatchlist();
      setLegendInspecting(false);
    } catch (err) {
      showToast(`載入失敗: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }

  // ---------------- Event Handlers ----------------
  const TAG_FILTER_KEY = "vpa-tag-filters";
  const TAG_FILTER_VALUES = new Set(["none", "red", "yellow", "green", "blue"]);
  const TAG_FILTER_COLORS = ["red", "yellow", "green", "blue"];
  const TAG_FILTER_LABELS = { red: "紅", yellow: "黃", green: "綠", blue: "藍" };

  // 加入新自選時自動套用目前篩選顏色：篩選有選顏色、沒有選「無」，
  // 且觀察清單中沒有任何無標籤項目時才套用（多色篩選時全部套上）；
  // 其餘情況維持無標籤，交由使用者手動選色。
  function autoTagsForNewWatchlistItem() {
    if (state.activeTagFilters.has("none")) return [];
    const colors = TAG_FILTER_COLORS.filter((t) => state.activeTagFilters.has(t));
    if (!colors.length) return [];
    const hasUntagged = state.watchlist.some(
      (i) => !Array.isArray(i.tags) || i.tags.length === 0
    );
    if (hasUntagged) return [];
    return colors;
  }

  function saveTagFilters() {
    try {
      localStorage.setItem(TAG_FILTER_KEY, JSON.stringify(Array.from(state.activeTagFilters)));
    } catch (_) {}
  }

  function readTagFilters() {
    let stored = null;
    try {
      stored = localStorage.getItem(TAG_FILTER_KEY);
    } catch (_) {}
    if (!stored) return;
    try {
      const parsed = JSON.parse(stored);
      if (!Array.isArray(parsed)) return;
      state.activeTagFilters = new Set(
        parsed.filter((v) => typeof v === "string" && TAG_FILTER_VALUES.has(v))
      );
    } catch (_) {}
    tagFilterBar.querySelectorAll(".tag-pill").forEach((btn) => {
      btn.classList.toggle("active", state.activeTagFilters.has(btn.dataset.filter));
    });
  }

  tagFilterBar.querySelectorAll(".tag-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      const filterKey = btn.dataset.filter;
      if (state.activeTagFilters.has(filterKey)) {
        state.activeTagFilters.delete(filterKey);
        btn.classList.remove("active");
      } else {
        state.activeTagFilters.add(filterKey);
        btn.classList.add("active");
      }
      saveTagFilters();
      renderWatchlist();
    });
  });

  function dismissSymbolTooltip() {
    if (symbolInputWrap) {
      symbolInputWrap.classList.add("tooltip-hidden");
    }
    symbolInput.blur();
  }

  function resetSymbolTooltip() {
    if (symbolInputWrap) {
      symbolInputWrap.classList.remove("tooltip-hidden");
    }
  }

  // ---------------- Symbol Search Suggestions ----------------
  let suggestTimer = null;
  let suggestSeq = 0;

  function closeSuggestions() {
    state.suggestions = [];
    state.suggestIndex = -1;
    state.suggestQuery = "";
    if (symbolSuggest) {
      symbolSuggest.innerHTML = "";
      symbolSuggest.classList.add("hidden");
      symbolSuggest.style.top = "";
    }
    if (symbolInputWrap) {
      symbolInputWrap.classList.remove("suggest-open");
    }
  }

  function appendHighlighted(el, text, query) {
    const q = (query || "").trim();
    const idx = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
    if (idx < 0) {
      el.textContent = text;
      return;
    }
    el.append(document.createTextNode(text.slice(0, idx)));
    const mark = document.createElement("mark");
    mark.textContent = text.slice(idx, idx + q.length);
    el.append(mark, document.createTextNode(text.slice(idx + q.length)));
  }

  function setSuggestIndex(idx) {
    if (!state.suggestions.length) return;
    const count = state.suggestions.length;
    state.suggestIndex = ((idx % count) + count) % count;
    symbolSuggest.querySelectorAll(".suggest-item").forEach((el, i) => {
      el.classList.toggle("active", i === state.suggestIndex);
    });
  }

  function renderSuggestions(results, query) {
    state.suggestions = Array.isArray(results) ? results : [];
    state.suggestIndex = state.suggestions.length ? 0 : -1;
    state.suggestQuery = query;
    symbolSuggest.innerHTML = "";
    if (!state.suggestions.length) {
      closeSuggestions();
      return;
    }
    state.suggestions.forEach((item, idx) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `suggest-item${idx === state.suggestIndex ? " active" : ""}`;
      row.setAttribute("role", "option");
      row.dataset.idx = String(idx);

      const main = document.createElement("span");
      main.className = "sg-main";
      const symbolEl = document.createElement("span");
      symbolEl.className = "sg-symbol";
      symbolEl.textContent = item.symbol;
      const nameEl = document.createElement("span");
      nameEl.className = "sg-name";
      appendHighlighted(nameEl, item.name || item.symbol, query);
      main.append(symbolEl, nameEl);

      const badge = document.createElement("span");
      badge.className = "sg-market";
      badge.textContent = item.market === "TW" ? "台股" : "美股";

      row.append(main, badge);
      row.addEventListener("mousedown", (e) => e.preventDefault());
      row.addEventListener("click", () => applySuggestion(idx));
      symbolSuggest.append(row);
    });
    symbolSuggest.classList.remove("hidden");
    if (isMobileLayout()) {
      const rect = symbolInput.getBoundingClientRect();
      symbolSuggest.style.top = `${Math.max(8, Math.round(rect.bottom + 8))}px`;
    } else {
      symbolSuggest.style.top = "";
    }
    symbolInputWrap.classList.add("suggest-open");
  }

  function applySuggestion(idx) {
    const item = state.suggestions[idx];
    if (!item) return;
    symbolInput.value = item.symbol;
    closeSuggestions();
    dismissSymbolTooltip();
    loadChart(item.symbol, state.interval);
  }

  async function fetchSuggestions(query) {
    const seq = ++suggestSeq;
    try {
      const data = await fetchJson(
        `/api/search?q=${encodeURIComponent(query)}&limit=8`
      );
      if (seq !== suggestSeq || symbolInput.value.trim() !== query) return;
      renderSuggestions(data.results || [], query);
    } catch (_) {
      if (seq === suggestSeq) closeSuggestions();
    }
  }

  function handleSymbolInput() {
    resetSymbolTooltip();
    const query = symbolInput.value.trim();
    clearTimeout(suggestTimer);
    if (!query) {
      closeSuggestions();
      return;
    }
    suggestTimer = setTimeout(() => fetchSuggestions(query), 220);
  }

  function looksLikeSymbolQuery(val) {
    if (/[\u4e00-\u9fff]/.test(val)) return false;
    return /^[\^A-Z0-9._=-]{1,14}$/.test(val);
  }

  async function searchByQuery(val) {
    const data = await fetchJson(
      `/api/search?q=${encodeURIComponent(val)}&limit=8`
    );
    return data.results || [];
  }

  function pickExactMatch(results, val) {
    const lower = val.toLowerCase();
    return results.find(
      (r) =>
        r.symbol.toLowerCase() === lower ||
        (r.name || "").trim().toLowerCase() === lower
    );
  }

  async function submitQuery(val) {
    dismissSymbolTooltip();
    if (looksLikeSymbolQuery(val)) {
      closeSuggestions();
      loadChart(val, state.interval);
      return;
    }
    try {
      const results = await searchByQuery(val);
      if (!results.length) {
        closeSuggestions();
        loadChart(val, state.interval);
        return;
      }
      const exact = pickExactMatch(results, val) ||
        (results.length === 1 ? results[0] : null);
      if (exact) {
        symbolInput.value = exact.symbol;
        closeSuggestions();
        loadChart(exact.symbol, state.interval);
        return;
      }
      renderSuggestions(results, val);
      symbolInput.focus();
    } catch (err) {
      showToast(`搜尋失敗: ${err.message}`);
    }
  }

  async function resolveSymbolForAdd(val) {
    if (looksLikeSymbolQuery(val)) return val;
    const results = await searchByQuery(val);
    const exact = pickExactMatch(results, val);
    if (exact) return exact.symbol;
    if (results.length === 1) return results[0].symbol;
    if (results.length > 1) {
      renderSuggestions(results, val);
      symbolInput.focus();
      throw new Error("請先從搜尋建議選擇標的");
    }
    return val;
  }

  if (symbolInputWrap) {
    symbolInputWrap.addEventListener("mouseenter", resetSymbolTooltip);
    symbolInputWrap.addEventListener("mouseleave", resetSymbolTooltip);
  }
  symbolInput.addEventListener("focus", resetSymbolTooltip);
  symbolInput.addEventListener("mousedown", resetSymbolTooltip);
  symbolInput.addEventListener("input", (e) => {
    if (e.isComposing) return;
    handleSymbolInput();
  });

  document.addEventListener("click", (e) => {
    if (symbolInputWrap && !symbolInputWrap.contains(e.target)) {
      closeSuggestions();
    }
  });
  // 方向鍵左右：可見範圍逐根平移（寬度不變），← 往過去一格、→ 往未來一格
  function shiftVisibleRangeByOne(delta) {
    const range = chart.timeScale().getVisibleLogicalRange();
    if (!range) return false;
    chart.timeScale().setVisibleLogicalRange({
      from: range.from + delta,
      to: range.to + delta,
    });
    return true;
  }

  function isTextEditable(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      return !["button", "submit", "checkbox", "radio", "range", "color", "file"].includes(t);
    }
    return false;
  }

  function focusSymbolInput() {
    symbolInput.focus();
    try {
      symbolInput.select();
    } catch (_) {
      // 忽略舊瀏覽器的選取失敗
    }
  }

  symbolInput.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      if (state.suggestions.length) {
        closeSuggestions();
        return;
      }
      dismissSymbolTooltip();
      return;
    }
    if (e.key === "ArrowDown" && state.suggestions.length) {
      e.preventDefault();
      setSuggestIndex(state.suggestIndex + 1);
      return;
    }
    if (e.key === "ArrowUp" && state.suggestions.length) {
      e.preventDefault();
      setSuggestIndex(state.suggestIndex - 1);
      return;
    }
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      state.suggestions.length &&
      state.suggestIndex >= 0 &&
      symbolInput.value.trim() === state.suggestQuery
    ) {
      e.preventDefault();
      applySuggestion(state.suggestIndex);
      return;
    }
    if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      btnAddWatchlist.click();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    // Ctrl+E / Cmd+E：隨時聚焦代號輸入框
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "e") {
      e.preventDefault();
      focusSymbolInput();
      return;
    }
    const inEditable = isTextEditable(document.activeElement);
    // Shift+Enter：非輸入情境直接觸發 +自選
    if (e.key === "Enter" && e.shiftKey && !inEditable) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      btnAddWatchlist.click();
      return;
    }
    // 單鍵 /：非輸入情境聚焦代號輸入框
    if (
      e.key === "/" &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey &&
      !inEditable
    ) {
      e.preventDefault();
      focusSymbolInput();
    }
  });

  symbolForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const val = symbolInput.value.trim();
    if (!val) return;
    submitQuery(val);
  });

  btnAddWatchlist.addEventListener("click", async () => {
    const rawVal = (symbolInput.value.trim() || state.symbol).trim();
    dismissSymbolTooltip();
    if (!rawVal) return;
    let val;
    try {
      val = await resolveSymbolForAdd(rawVal);
    } catch (err) {
      showToast(err.message);
      return;
    }
    const autoTags = autoTagsForNewWatchlistItem();
    setLoading(true, `正在加入 ${val} 並同步完整週期資料...`);
    try {
      const res = await fetchJson("/api/watchlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(autoTags.length ? { symbol: val, tags: autoTags } : { symbol: val }),
      });
      const wasNewItem = !state.watchlist.some((i) => i.symbol === res.item.symbol);
      const appliedTags = wasNewItem
        ? autoTags.filter((t) => (res.item.tags || []).includes(t))
        : [];
      const tagHint = appliedTags.length
        ? `，已自動套用「${appliedTags.map((t) => TAG_FILTER_LABELS[t] || t).join("、")}」標籤`
        : "";
      showToast(`已加入自選清單: ${res.item.symbol}${tagHint}`);
      await loadWatchlist();
      await loadChart(res.item.symbol, state.interval);
    } catch (err) {
      showToast(`加入失敗: ${err.message}`);
      setLoading(false);
    }
  });

  tfGroup.querySelectorAll(".tf-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      tfGroup.querySelectorAll(".tf-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      loadChart(state.symbol, btn.dataset.tf);
    });
  });

  chkNotes.addEventListener("change", () => {
    setNotesVisible(chkNotes.checked);
  });

  chkVpaMarkers.addEventListener("change", () => {
    state.showMarkers = chkVpaMarkers.checked;
    applyChartSeriesData();
  });

  chkVap.addEventListener("change", () => {
    state.showVap = chkVap.checked;
    if (!state.showVap) {
      clearBarSelection(false);
      clearBandSelection(false);
    }
    scheduleVapRedraw();
  });

  if (selectVolumeMetric) {
    selectVolumeMetric.addEventListener("change", () => {
      const next = selectVolumeMetric.value;
      if (next === state.volumeMetric) return;
      state.volumeMetric = next;
      state.volumeMetricUserSet = true;
      renderVolumeMetricControl();
      loadChart(state.symbol, state.interval);
    });
  }

  selectVapBins.addEventListener("change", () => {
    state.vapBins = parseInt(selectVapBins.value, 10) || 40;
    if (state.selectedBarTime != null) {
      const bar = state.barMap.get(state.selectedBarTime);
      if (bar) requestSelectedBarVap(bar);
    }
    scheduleVapRedraw();
  });

  btnColorScheme.addEventListener("click", () => {
    state.twColorMode = !state.twColorMode;
    btnColorScheme.textContent = state.twColorMode ? "台股紅漲" : "國際綠漲";
    applyChartSeriesData();
    scheduleVapRedraw();
    renderWatchlist();
  });

  btnToggleSidebar.addEventListener("click", () => {
    if (isMobileLayout()) {
      setSidebarOpen(!isSidebarOpen());
      setTimeout(refreshChartForViewport, 260);
      return;
    }
    sidebar.classList.toggle("collapsed");
    setTimeout(() => {
      chart.applyOptions({
        width: chartContainer.clientWidth,
        height: chartContainer.clientHeight,
      });
      scheduleVapRedraw();
    }, 220);
  });

  if (sidebarBackdrop) {
    sidebarBackdrop.addEventListener("click", () => setSidebarOpen(false));
  }

  if (btnToggleToolbar) {
    btnToggleToolbar.addEventListener("click", () => {
      const willCollapse = topbar
        ? !topbar.classList.contains("toolbar-collapsed")
        : false;
      setToolbarCollapsed(willCollapse);
      setTimeout(refreshChartForViewport, 60);
    });
  }

  btnSync.addEventListener("click", async () => {
    setLoading(true, `同步 ${state.symbol} 最新資料...`);
    try {
      await fetchJson("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol: state.symbol, full: false }),
      });
      // Stamp the button right away; the watchlist/chart reloads below then
      // overwrite it with the backend's authoritative last_synced_at.
      state.lastSyncedAt = new Date().toISOString();
      renderSyncButton();
      showToast(`${state.symbol} 同步完成`);
      await loadWatchlist();
      await loadChart(state.symbol, state.interval);
    } catch (err) {
      showToast(`同步失敗: ${err.message}`);
      setLoading(false);
    }
  });

  // Boot
  (async function init() {
    readNotesPreference();
    readTagFilters();
    setToolbarCollapsed(initToolbarCollapsed(), false);
    syncSidebarForViewport();
    // Mobile default: keep watchlist drawer closed so chart is usable immediately
    if (isMobileLayout()) {
      setSidebarOpen(false);
    }
    await loadVersion();
    await loadWatchlist();
    if (state.watchlist.length > 0) {
      state.symbol = state.watchlist[0].symbol;
    }
    await loadChart(state.symbol, state.interval);
    syncSidebarForViewport();
    refreshChartForViewport();
  })();
})();
