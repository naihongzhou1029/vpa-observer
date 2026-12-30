import {
  chartRangeHref,
  chartRangeTokenAtOffset,
  findChartRangeTokens,
  formatChartRangeCore,
  formatChartRangeToken,
  parseChartRangeText,
} from "./chart-range.js?v=20261230aj";
import { nextParagraphOffset } from "./note-caret.js?v=20261230aj";

(() => {
  const SYMBOL_RE = /^[A-Z0-9^][A-Z0-9._^=-]{0,31}$/;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const MAX_IMAGE_DIM = 1600;
  const IMAGE_QUALITY = 0.86;
  const AUTOSAVE_DELAY = 900;
  const LARGE_FILE_BYTES = 8 * 1024 * 1024;
  const VERSION = "20261230aj";
  const CHART_PREF_KEY = "vpa-note-chart";
  const CHART_LOCK_PREF_KEY = "vpa-note-chart-locked";
  const MODE_PREF_KEY = "vpa-note-mode";
  const MOBILE_QUERY = "(max-width: 900px)";

  const params = new URLSearchParams(window.location.search);
  const symbol = (params.get("symbol") || "").trim().toUpperCase();
  let date = (params.get("date") || "").trim();
  const market = params.get("market") === "US" ? "US" : "TW";
  const nameParam = (params.get("name") || "").trim().slice(0, 80);

  // 主畫面開啟筆記時帶來的線圖週期與可見時間窗（tf / winFrom / winTo 及小數格位）：
  // 筆記頁打開即還原成同一週期、同一段可見時間，方便直接接續分析。
  const CHART_TFS = ["5m", "15m", "60m", "1d", "1w", "1mo"];
  const chartTfParam = params.get("tf") || "";
  function parseChartWindowParam() {
    const from = Number(params.get("winFrom"));
    const to = Number(params.get("winTo"));
    if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from) || from <= 0) return null;
    const frac = (key) => {
      const v = Number(params.get(key));
      // 格位小數在畫面邊界貼齊資料起訖時可超過 [-1, 1]（右側／左側空白都算格數），故只夾一個防呆範圍
      return Number.isFinite(v) ? Math.max(-5000, Math.min(5000, v)) : 0;
    };
    return {
      from: Math.round(from),
      to: Math.round(to),
      fromFrac: frac("winFromFrac"),
      toFrac: frac("winToFrac"),
    };
  }
  const initialChartWindow = parseChartWindowParam();

  const el = {
    symbol: document.getElementById("note-symbol"),
    name: document.getElementById("note-name"),
    dateBadge: document.getElementById("note-date-badge"),
    newBadge: document.getElementById("note-new-badge"),
    dateSelect: document.getElementById("note-date-select"),
    saveStatus: document.getElementById("note-save-status"),
    saveText: document.getElementById("note-save-text"),
    errorBanner: document.getElementById("note-load-error"),
    conflictBanner: document.getElementById("note-conflict"),
    conflictReload: document.getElementById("note-conflict-reload"),
    conflictOverwrite: document.getElementById("note-conflict-overwrite"),
    workspace: document.getElementById("note-workspace"),
    toolbar: document.getElementById("note-toolbar"),
    toolbarButtons: document.getElementById("note-toolbar-buttons"),
    modeSwitch: document.getElementById("note-mode-switch"),
    chartToggle: document.getElementById("note-chart-toggle"),
    editorHost: document.getElementById("note-editor"),
    fallback: document.getElementById("note-fallback"),
    imageInput: document.getElementById("note-image-input"),
    stats: document.getElementById("note-stats"),
    toast: document.getElementById("note-toast"),
    chartPane: document.getElementById("note-chart-pane"),
    chartTogglePane: document.getElementById("note-chart-close"),
    chartEl: document.getElementById("note-chart"),
    chartStars: document.getElementById("note-chart-stars"),
    chartLegend: document.getElementById("note-chart-legend"),
    chartReadout: document.getElementById("note-chart-readout"),
    chartStatus: document.getElementById("note-chart-status"),
    chartSync: document.getElementById("note-chart-sync"),
    chartJump: document.getElementById("note-chart-jump"),
    rangeBackdrop: document.getElementById("note-range-backdrop"),
    rangeDialog: document.getElementById("note-range-dialog"),
    rangeTitle: document.getElementById("note-range-title"),
    rangePresets: document.getElementById("note-range-presets"),
    rangeFrom: document.getElementById("note-range-from"),
    rangeTo: document.getElementById("note-range-to"),
    rangeText: document.getElementById("note-range-text"),
    rangeFormatRow: document.getElementById("note-range-format-row"),
    rangePreview: document.getElementById("note-range-preview"),
    rangeError: document.getElementById("note-range-error"),
    rangeCancel: document.getElementById("note-range-cancel"),
    rangeApply: document.getElementById("note-range-apply"),
    rangeClose: document.getElementById("note-range-close"),
    chartLock: document.getElementById("note-chart-lock"),
    chartCopy: document.getElementById("note-chart-copy"),
    chartInsert: document.getElementById("note-chart-insert"),
    tfGroup: document.getElementById("note-tf-group"),
    chartMenu: document.getElementById("note-chart-menu"),
    chartMenuBackdrop: document.getElementById("note-chart-menu-backdrop"),
    chartMenuTitle: document.getElementById("note-chart-menu-title"),
    chartMenuSub: document.getElementById("note-chart-menu-sub"),
    chartMenuEdit: document.getElementById("note-chart-menu-edit"),
    chartMenuDelete: document.getElementById("note-chart-menu-delete"),
    exportPdf: document.getElementById("note-export-pdf"),
    printRoot: document.getElementById("note-print"),
    exportMenu: document.getElementById("note-export-menu"),
    exportMenuBackdrop: document.getElementById("note-export-menu-backdrop"),
    exportMenuSub: document.getElementById("note-export-menu-sub"),
    exportPortrait: document.getElementById("note-export-portrait"),
    exportLandscape: document.getElementById("note-export-landscape"),
    exportHtml: document.getElementById("note-export-html"),
  };

  let editorApi = null;
  let chartApi = null;
  let chartInterval = CHART_TFS.includes(chartTfParam) ? chartTfParam : "1d";
  let chartLoading = false;
  let chartLocked = false;
  let usingFallback = false;
  let data = null;
  let revision = "";
  let lastSaved = "";
  let annotations = [];
  let lastSavedAnnotations = [];
  let dirty = false;
  let saving = false;
  let pendingSave = false;
  let conflict = false;
  let loaded = false;
  let loadingContent = false;
  let saveTimer = null;
  let retryTimer = null;
  let statsTimer = null;
  let toastTimer = null;
  let notesChannel = null;
  let chartResizeTimer = null;
  let noteSwitchSeq = 0;
  let noteMenuTarget = null;
  let chartCaptureBusy = false;
  let exportingPdf = false;
  let printTitleRestoreTimer = null;
  let pendingExportContent = "";
  let rangeDialogMode = "jump";
  let rangeDialogReturnFocus = null;

  let saveUrl = `/api/notes/${encodeURIComponent(symbol)}/${encodeURIComponent(
    date
  )}`;

  function isValidDate(value) {
    if (!DATE_RE.test(value)) return false;
    const [year, month, day] = value.split("-").map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return (
      parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month - 1 &&
      parsed.getUTCDate() === day
    );
  }

  const dateLabelFormatter = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  });

  function parseDate(value) {
    const [year, month, day] = String(value || "").split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day, 12));
  }

  function formatDateLabel(value) {
    return value ? dateLabelFormatter.format(parseDate(value)) : "--";
  }

  function editorUrlFor(targetDate) {
    const name = (data && data.name) || el.name.textContent || "";
    const namePart = name ? `&name=${encodeURIComponent(name)}` : "";
    const winPart = initialChartWindow
      ? `&tf=${encodeURIComponent(chartInterval)}&winFrom=${initialChartWindow.from}&winTo=${initialChartWindow.to}&winFromFrac=${initialChartWindow.fromFrac}&winToFrac=${initialChartWindow.toFrac}`
      : "";
    return `/note?symbol=${encodeURIComponent(symbol)}&date=${encodeURIComponent(
      targetDate
    )}&market=${encodeURIComponent(market)}${namePart}${winPart}`;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${Math.round(bytes)} B`;
  }

  function showToast(message) {
    el.toast.textContent = message;
    el.toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.add("hidden"), 3000);
  }

  function setStatus(kind, text) {
    el.saveStatus.className = `note-save-status is-${kind}`;
    el.saveText.textContent = text;
  }

  function showFatal(message) {
    el.errorBanner.textContent = message;
    el.errorBanner.classList.remove("hidden");
    el.editorHost.classList.add("hidden");
    el.fallback.classList.add("hidden");
    el.fallback.disabled = true;
    setStatus("error", "無法開啟");
  }

  function showConflict() {
    el.conflictBanner.classList.remove("hidden");
  }

  function hideConflict() {
    el.conflictBanner.classList.add("hidden");
  }

  async function apiFetch(url, options = {}) {
    const resp = await fetch(url, { cache: "no-store", ...options });
    let body = null;
    try {
      body = await resp.json();
    } catch (_) {
      body = null;
    }
    if (!resp.ok) {
      const detail = body && body.detail;
      const message =
        (detail && detail.message) ||
        (typeof detail === "string" ? detail : "") ||
        resp.statusText ||
        `HTTP ${resp.status}`;
      const error = new Error(message);
      error.status = resp.status;
      error.body = body;
      throw error;
    }
    return body;
  }

  function getContent() {
    if (usingFallback) return el.fallback.value;
    if (editorApi) return editorApi.getValue();
    return "";
  }

  // 線圖加註（OHLC／成交量／日期標籤）：不是內文，隨同篇筆記一起存入
  // 後端的 annotations 欄位；正規化規則與後端及線圖端一致（依時間與週期
  // 排序、欄位依 canonical 順序），讓未儲存比較不因順序或重複而誤判。
  const ANNOTATION_FIELDS = ["open", "high", "low", "close", "volume", "date"];
  const ANNOTATION_INTERVALS = new Set(["5m", "15m", "60m", "1d", "1w", "1mo"]);

  function normalizeAnnotations(list) {
    if (!Array.isArray(list)) return [];
    const byKey = new Map();
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const time = Math.round(Number(entry.time));
      const interval = String(entry.interval || "");
      if (
        !Number.isFinite(time) ||
        time <= 0 ||
        !ANNOTATION_INTERVALS.has(interval) ||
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

  function cloneAnnotations(list) {
    return normalizeAnnotations(list).map((entry) => ({
      time: entry.time,
      interval: entry.interval,
      fields: [...entry.fields],
    }));
  }

  function annotationsEqual(a, b) {
    return JSON.stringify(normalizeAnnotations(a)) === JSON.stringify(normalizeAnnotations(b));
  }

  function hasUnsavedChanges() {
    return dirty || !annotationsEqual(annotations, lastSavedAnnotations);
  }

  function applyServerAnnotations(list) {
    annotations = cloneAnnotations(list);
    lastSavedAnnotations = cloneAnnotations(annotations);
    if (chartApi && typeof chartApi.setAnnotations === "function") {
      chartApi.setAnnotations(annotations);
    }
  }

  function onChartAnnotationsChange(next) {
    annotations = normalizeAnnotations(next);
    if (!loaded || conflict) return;
    if (saving) {
      pendingSave = true;
      return;
    }
    clearTimeout(saveTimer);
    setStatus("dirty", "等待儲存…");
    saveTimer = setTimeout(() => {
      saveNow("auto");
    }, 350);
  }

  function updateHeader() {
    el.symbol.textContent = symbol;
    const displayName =
      (data && data.name) || nameParam || el.name.textContent || "";
    el.name.textContent = displayName;
    el.name.title = displayName;
    el.dateBadge.textContent = formatDateLabel(date);
    el.dateBadge.title = "日期是 Markdown 的第一階標題，內文建議使用 H2 以下";
    el.newBadge.classList.toggle("hidden", !!(data && data.exists));
    document.title = `${symbol} 投資筆記 · ${date} · VPA-Observer`;
  }

  function updateDateSelect(notes) {
    const list = Array.isArray(notes) ? notes : [];
    const titleByDate = new Map();
    const dates = [];
    for (const note of list) {
      if (!note || !note.date) continue;
      if (!dates.includes(note.date)) dates.push(note.date);
      if (note.title) titleByDate.set(note.date, note.title);
    }
    if (!dates.includes(date)) dates.push(date);
    dates.sort((a, b) => String(b).localeCompare(String(a)));

    el.dateSelect.innerHTML = "";
    for (const value of dates) {
      const option = document.createElement("option");
      option.value = value;
      const title = titleByDate.get(value);
      const isNew = value === date && !(data && data.exists);
      option.textContent = `${formatDateLabel(value)}${title ? ` · ${title}` : ""}${
        isNew ? "（新）" : ""
      }`;
      if (value === date) option.selected = true;
      el.dateSelect.append(option);
    }
    el.dateSelect.disabled = dates.length <= 1;
  }

  function updateStatsNow() {
    const content = getContent();
    const images =
      (content.match(/!\[[^\]]*\]\(\s*(?:data:|https?:)[^)]*\)/g) || []).length;
    const plain = content
      .replace(/!\[[^\]]*\]\(\s*(?:data:|https?:)[^)]*\)/g, "")
      .replace(/<img\b[^>]*>/gi, "")
      .replace(/[*_`~>#\[\]()!|]/g, " ")
      .replace(/\s+/g, "");
    const approxBytes = content.length;
    const fileSize = Math.max(
      approxBytes,
      data && Number.isFinite(data.file_size) ? data.file_size : 0
    );
    el.stats.textContent = `${plain.length.toLocaleString()} 字 · ${images} 張圖${
      fileSize > 0 ? ` · 檔案 ${formatBytes(fileSize)}` : ""
    }`;
    el.stats.classList.toggle("is-warn", fileSize > LARGE_FILE_BYTES);
    el.stats.title =
      fileSize > LARGE_FILE_BYTES
        ? "筆記檔案較大，建議減少或壓縮圖片"
        : "字數不含圖片與空白";
  }

  function scheduleStats() {
    clearTimeout(statsTimer);
    statsTimer = setTimeout(updateStatsNow, 250);
  }

  function markDirty() {
    if (!loaded || loadingContent) return;
    dirty = true;
    scheduleStats();
    if (conflict) return;
    setStatus("dirty", "等待儲存…");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveNow("auto");
    }, AUTOSAVE_DELAY);
  }

  function broadcast(action, targetDate = date) {
    try {
      if (!notesChannel) notesChannel = new BroadcastChannel("vpa-notes");
      notesChannel.postMessage({
        symbol,
        date: targetDate,
        action,
        at: Date.now(),
      });
    } catch (_) {
      // optional
    }
  }

  async function saveNow(reason = "auto", forceOverwrite = false) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (conflict && !forceOverwrite) return false;
    if (saving) {
      pendingSave = true;
      return false;
    }

    const content = getContent();
    const annSnapshot = normalizeAnnotations(annotations);
    if (
      !forceOverwrite &&
      content === lastSaved &&
      annotationsEqual(annSnapshot, lastSavedAnnotations)
    ) {
      dirty = false;
      if (reason === "manual") setStatus("saved", "已是最新");
      return true;
    }
    if (
      !forceOverwrite &&
      data &&
      !data.exists &&
      !content.trim() &&
      !lastSaved.trim() &&
      !annSnapshot.length &&
      !lastSavedAnnotations.length
    ) {
      dirty = false;
      setStatus("saved", "尚未新增內容");
      return true;
    }

    saving = true;
    pendingSave = false;
    setStatus("saving", "儲存中…");
    try {
      const body = JSON.stringify({
        content,
        annotations: annSnapshot,
        base_revision: forceOverwrite ? null : revision,
        force: !!forceOverwrite,
      });
      const res = await apiFetch(saveUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body,
      });

      revision = res.revision || "";
      lastSaved = content;
      const savedAnnotations = normalizeAnnotations(res.annotations || annSnapshot);
      lastSavedAnnotations = cloneAnnotations(savedAnnotations);
      if (annotationsEqual(annotations, annSnapshot)) {
        annotations = cloneAnnotations(savedAnnotations);
      }
      data = Object.assign({}, data, {
        exists: !!res.exists,
        content: res.content || "",
        annotations: savedAnnotations,
        title: res.title || "",
        notes: res.notes || [],
        updated_at: res.updated_at,
        file_size: res.file_size || 0,
        name: (data && data.name) || res.name || "",
      });
      dirty =
        getContent() !== lastSaved ||
        !annotationsEqual(annotations, lastSavedAnnotations);
      conflict = false;
      clearTimeout(retryTimer);
      hideConflict();
      updateHeader();
      updateDateSelect(data.notes);
      updateStatsNow();
      if (chartApi && typeof chartApi.setNotes === "function") {
        chartApi.setNotes(data.notes || []);
      }
      if (chartApi && typeof chartApi.setNoteDate === "function") {
        chartApi.setNoteDate(date);
      }
      if (dirty || pendingSave) {
        setStatus("dirty", "等待儲存…");
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => saveNow("auto"), 300);
      } else {
        const time = new Date().toLocaleTimeString("zh-TW", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        });
        setStatus("saved", `已儲存 ${time}`);
      }
      broadcast("save");
      return true;
    } catch (err) {
      if (err.status === 409) {
        conflict = true;
        setStatus("conflict", "版本衝突，已暫停自動儲存");
        showConflict();
        return false;
      }
      if (err.status === 413) {
        setStatus("error", "筆記過大，未儲存");
        showToast(err.message);
        return false;
      }
      setStatus("error", "儲存失敗，將自動重試");
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        if (!conflict) saveNow("retry");
      }, 4000);
      return false;
    } finally {
      saving = false;
      if (pendingSave && !conflict) {
        pendingSave = false;
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => saveNow("auto"), 200);
      }
    }
  }

  function setEditorValue(text) {
    loadingContent = true;
    if (usingFallback) {
      el.fallback.value = text || "";
    } else if (editorApi) {
      editorApi.setValue(text || "");
    }
    window.setTimeout(() => {
      loadingContent = false;
    }, 80);
  }

  async function reloadLatestSection() {
    try {
      const fresh = await apiFetch(saveUrl);
      setEditorValue(fresh.content || "");
      lastSaved = fresh.content || "";
      revision = fresh.revision || "";
      data = Object.assign({}, data, fresh);
      applyServerAnnotations(fresh.annotations);
      dirty = false;
      conflict = false;
      hideConflict();
      updateHeader();
      updateDateSelect(data.notes || []);
      updateStatsNow();
      if (chartApi && typeof chartApi.setNotes === "function") {
        chartApi.setNotes(data.notes || []);
      }
      setStatus("saved", "已載入最新版本");
      showToast("已載入最新版本");
    } catch (err) {
      showToast(`載入失敗：${err.message}`);
    }
  }

  // Wait for any in-flight autosave, then save the current note if needed.
  // Returns false when switching must be aborted (conflict or unsaved edits).
  async function ensureCurrentNoteSaved() {
    if (conflict) return false;
    const deadline = Date.now() + 3000;
    while (saving && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (conflict) return false;
    if (hasUnsavedChanges()) {
      const ok = await saveNow("navigate");
      if (!ok || hasUnsavedChanges() || saving || conflict) return false;
    }
    return !hasUnsavedChanges() && !saving && !conflict;
  }

  // ---------------- 匯出：PDF 以列印版面存檔，HTML 產自包含單檔供手機傳閱 ----------------
  // 瀏覽器原生列印的好處是中文字型、內嵌 WebP/圖片與分頁排版都由使用者裝置
  // 處理，文字仍可搜尋選取；伺服器端產 PDF 反而要處理字型與 WebP 轉檔。
  // 匯出渲染前把有效的區間 token 先換成連結（理由同主畫面預覽：避免 ~ 被
  // GFM 刪除線誤配切碎 token，三種寫法一併換成同一種錨點）。圍欄區塊跳過。
  function linkifyChartRangeTokensForPrint(markdown) {
    let inFence = false;
    return String(markdown || "")
      .split("\n")
      .map((line) => {
        if (/^[ \t]{0,3}(`{3,}|~{3,})/.test(line)) {
          inFence = !inFence;
          return line;
        }
        if (inFence) return line;
        const tokens = findChartRangeTokens(line);
        if (!tokens.length) return line;
        let out = "";
        let cursor = 0;
        for (const token of tokens) {
          out += line.slice(cursor, token.index);
          const rawLabel =
            token.kind === "markdown" ? token.label : line.slice(token.index, token.end);
          const label = escapeHtmlText(rawLabel).replace(/~/g, "&#126;");
          out += `<a href="${chartRangeHref(token.from, token.to)}" data-chart-from="${token.from}" data-chart-to="${token.to}">${label}</a>`;
          cursor = token.end;
        }
        out += line.slice(cursor);
        return out;
      })
      .join("\n");
  }

  function renderMarkdownForPrint(markdown) {
    const text = String(markdown || "");
    if (window.marked && typeof window.marked.parse === "function") {
      try {
        const html = window.marked.parse(linkifyChartRangeTokensForPrint(text), {
          gfm: true,
          breaks: true,
        });
        if (window.DOMPurify) {
          return window.DOMPurify.sanitize(html, {
            FORBID_TAGS: [
              "style",
              "iframe",
              "form",
              "button",
              "textarea",
              "select",
              "object",
              "embed",
            ],
            FORBID_ATTR: ["style"],
          });
        }
        return html;
      } catch (_) {
        // fall through to plain text
      }
    }
    // CDN 載入失敗時退回純文字，圖片改佔位字樣，避免印出整段 Base64。
    const withoutImages = text.replace(
      /!\[[^\]]*\]\(\s*(?:data:|https?:)[^)]*\)/g,
      "🖼️（圖片）"
    );
    const div = document.createElement("div");
    div.textContent = withoutImages;
    return `<p>${div.innerHTML.replace(/\r?\n/g, "<br>")}</p>`;
  }

  // 列印標題只取名稱開頭的中文段：台股雙語名（如「加權指數 TSEC …」）
  // 全名放在標題與建議檔名都太冗長，沒有中文開頭時保留全名。
  function printShortName() {
    const full = (
      (data && data.name) ||
      nameParam ||
      el.name.textContent ||
      ""
    ).trim();
    const cjkLead = full.match(
      /^([\u2E80-\u9FFF\uAC00-\uD7A3\uF900-\uFAFF·・\-]+)/
    );
    return cjkLead ? cjkLead[1].trim() : full;
  }

  function buildPrintDocument(content, orientation = "portrait") {
    const root = el.printRoot;
    if (!root) return;
    root.className =
      orientation === "landscape" ? "note-print is-landscape" : "note-print";
    root.textContent = "";
    const displayName = printShortName();

    const eyebrow = document.createElement("div");
    eyebrow.className = "note-print-eyebrow";
    eyebrow.textContent = "VPA-Observer · 投資筆記";

    const title = document.createElement("h1");
    title.className = "note-print-title";
    title.textContent = displayName ? `${symbol} ${displayName}` : symbol;

    const meta = document.createElement("div");
    meta.className = "note-print-meta";
    meta.textContent = formatDateLabel(date);

    const rule = document.createElement("hr");
    rule.className = "note-print-rule";

    const body = document.createElement("div");
    body.className = "note-print-body";
    body.innerHTML = renderMarkdownForPrint(content);

    const foot = document.createElement("div");
    foot.className = "note-print-foot";
    foot.textContent = `VPA-Observer 匯出 · ${symbol} · ${date}`;

    root.append(eyebrow, title, meta, rule, body, foot);
  }

  function waitForPrintImages(root) {
    const images = Array.from(root.querySelectorAll("img"));
    return Promise.all(
      images.map(async (img) => {
        let load;
        if (typeof img.decode === "function") {
          load = img.decode();
        } else if (!img.complete) {
          load = new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = reject;
          });
        } else {
          return;
        }
        // 單張圖逾時或解碼失敗不阻擋匯出，避免一張壞圖卡住整篇。
        await Promise.race([
          load.catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 8000)),
        ]);
      })
    );
  }

  // Chrome 列印畫面沒有方向選項，方向由 CSS 的 @page 尺寸決定；系統列印
  // 對話框雖有方向選項，但 macOS 未選印表機時 PDF 按鈕會被停用。故方向改
  // 在頁面內先選，再以動態注入的 @page 規則交給瀏覽器列印（Save as PDF）。
  const PRINT_PAGE_STYLE_ID = "note-print-page-style";

  function applyPrintPageOrientation(orientation) {
    let style = document.getElementById(PRINT_PAGE_STYLE_ID);
    if (!style) {
      style = document.createElement("style");
      style.id = PRINT_PAGE_STYLE_ID;
      document.head.append(style);
    }
    style.textContent =
      orientation === "landscape"
        ? "@page { size: A4 landscape; margin: 12mm 14mm; }"
        : "@page { size: A4 portrait; margin: 18mm 16mm; }";
  }

  function clearPrintPageOrientation() {
    const style = document.getElementById(PRINT_PAGE_STYLE_ID);
    if (style) style.remove();
  }

  function setExportBusy(busy) {
    if (!el.exportPdf) return;
    el.exportPdf.disabled = busy;
    el.exportPdf.textContent = busy ? "匯出中…" : "匯出";
  }

  // 依圖片寬高多數決建議方向：線圖截圖多為橫圖，無圖或直圖較多時用直式。
  async function recommendPrintOrientation(content) {
    const srcs = [];
    const re = /!\[[^\]]*\]\(\s*([^)\s]+)\)/g;
    let match;
    while ((match = re.exec(content))) {
      if (/^(?:data:|https?:)/i.test(match[1])) srcs.push(match[1]);
    }
    if (!srcs.length) return "portrait";
    let landscape = 0;
    let portrait = 0;
    await Promise.all(
      srcs.map(
        (src) =>
          new Promise((resolve) => {
            const img = new Image();
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              resolve();
            };
            const timer = setTimeout(finish, 4000);
            img.onload = () => {
              clearTimeout(timer);
              if ((img.naturalWidth || 0) > (img.naturalHeight || 0)) {
                landscape += 1;
              } else if ((img.naturalHeight || 0) > 0) {
                portrait += 1;
              }
              finish();
            };
            img.onerror = () => {
              clearTimeout(timer);
              finish();
            };
            img.src = src;
          })
      )
    );
    return landscape > portrait ? "landscape" : "portrait";
  }

  function hideExportMenu() {
    if (el.exportMenu) el.exportMenu.classList.add("hidden");
    if (el.exportMenuBackdrop) {
      el.exportMenuBackdrop.classList.add("hidden");
    }
    if (el.exportPdf && exportingPdf === false) {
      el.exportPdf.disabled = false;
    }
  }

  function openExportMenu(recommended) {
    if (!el.exportMenu || !el.exportPdf) return;
    const isLandscape = recommended === "landscape";
    if (el.exportMenuSub) {
      el.exportMenuSub.textContent = isLandscape
        ? "手機閱讀選 HTML；需要紙本選橫式 PDF（線圖較大）"
        : "手機閱讀選 HTML；需要紙本選直式 PDF";
    }
    const mark = (btn, on) => {
      const badge = btn && btn.querySelector(".note-export-recommend");
      if (badge) badge.classList.toggle("hidden", !on);
    };
    mark(el.exportPortrait, !isLandscape);
    mark(el.exportLandscape, isLandscape);

    el.exportMenu.classList.remove("hidden");
    if (el.exportMenuBackdrop) {
      el.exportMenuBackdrop.classList.remove("hidden");
    }
    const rect = el.exportPdf.getBoundingClientRect();
    const width = el.exportMenu.offsetWidth;
    const height = el.exportMenu.offsetHeight;
    const gap = 6;
    let left = rect.right - width;
    let top = rect.bottom + gap;
    if (top + height > window.innerHeight - 8) {
      top = rect.top - height - gap;
    }
    left = Math.max(
      8,
      Math.min(window.innerWidth - width - 8, left)
    );
    top = Math.max(8, top);
    el.exportMenu.style.left = `${Math.round(left)}px`;
    el.exportMenu.style.top = `${Math.round(top)}px`;
    const focusTarget = isLandscape
      ? el.exportLandscape
      : el.exportPortrait;
    if (focusTarget) focusTarget.focus();
  }

  async function performPrint(orientation, content) {
    exportingPdf = true;
    setExportBusy(true);
    clearTimeout(printTitleRestoreTimer);
    let cleaned = false;
    const cleanupPrint = () => {
      if (cleaned) return;
      cleaned = true;
      document.title = `${symbol} 投資筆記 · ${date} · VPA-Observer`;
      clearPrintPageOrientation();
    };
    window.addEventListener("afterprint", cleanupPrint, { once: true });
    try {
      buildPrintDocument(content, orientation);
      await waitForPrintImages(el.printRoot);
      applyPrintPageOrientation(orientation);
      const displayName = printShortName();
      // 瀏覽器以頁面標題建議 PDF 檔名，故匯出期間暫時改標題。
      document.title = displayName
        ? `${symbol} ${displayName} 投資筆記 ${date}`
        : `${symbol} 投資筆記 ${date}`;
      showToast(
        "請在瀏覽器列印畫面選「Save as PDF」存檔，不要選系統列印對話框"
      );
      window.print();
      // Safari 等瀏覽器在對話框開啟時就回到這裡；@page 樣式必須留到
      // 對話框關閉後才移除，否則預覽方向會被改回直式。延遲清理兜底。
      printTitleRestoreTimer = setTimeout(cleanupPrint, 120000);
    } catch (err) {
      cleanupPrint();
      showToast(`匯出 PDF 失敗：${err.message}`);
    } finally {
      exportingPdf = false;
      setExportBusy(false);
    }
  }

  // HTML 單檔：圖片已是 data: 內嵌，整份檔自包含、不需伺服器與網路；
  // 版面依螢幕寬度重新排版（手機滿寬、點圖可再 pinch 縮放），並跟隨系統深淺色。
  const EXPORT_HTML_CSS = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: #f5f4f0; color: #1c1c1e; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang TC", "PingFang SC", "Noto Sans TC", "Microsoft JhengHei", sans-serif; font-size: 17px; line-height: 1.85; overflow-wrap: anywhere; }
article { max-width: 760px; margin: 0 auto; padding: 28px 20px 48px; }
.eyebrow { color: #8a8a8e; font-size: 12px; font-weight: 700; letter-spacing: 2px; }
header { border-bottom: 2px solid #1c1c1e; padding-bottom: 16px; margin-bottom: 22px; }
header h1 { margin: 6px 0 4px; font-size: 26px; line-height: 1.4; }
.meta { color: #6b6b70; font-size: 14px; }
.content h1, .content h2, .content h3, .content h4, .content h5, .content h6 { line-height: 1.45; margin: 26px 0 10px; }
.content h1 { font-size: 22px; }
.content h2 { font-size: 20px; }
.content h3 { font-size: 18px; }
.content h4, .content h5, .content h6 { font-size: 17px; }
.content p { margin: 0 0 16px; }
.content ul, .content ol { margin: 0 0 16px; padding-left: 24px; }
.content li { margin-bottom: 6px; }
.content blockquote { margin: 0 0 16px; padding: 2px 0 2px 14px; border-left: 3px solid #b9b9bd; color: #44484e; }
.content img { display: block; max-width: 100%; height: auto; margin: 14px auto; border-radius: 10px; }
.content a { color: #0b5fd7; }
.content code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 0.92em; background: rgba(127, 127, 127, 0.14); padding: 1px 5px; border-radius: 5px; }
.content pre { background: #ffffff; border: 1px solid #e2e1dc; border-radius: 10px; padding: 12px 14px; overflow-x: auto; font-size: 14px; line-height: 1.6; margin: 0 0 16px; }
.content pre code { background: transparent; padding: 0; }
.content table { display: block; overflow-x: auto; border-collapse: collapse; margin: 0 0 16px; font-size: 15px; }
.content th, .content td { border: 1px solid #c9c9cd; padding: 7px 10px; text-align: left; white-space: nowrap; }
.content th { background: rgba(127, 127, 127, 0.1); }
.content hr { border: none; border-top: 1px solid #c9c9cd; margin: 28px 0; }
footer { margin-top: 36px; padding-top: 12px; border-top: 1px solid #d8d7d2; color: #8a8a8e; font-size: 13px; text-align: right; }
@media (prefers-color-scheme: dark) {
  body { background: #131518; color: #e9eaeb; }
  header { border-bottom-color: #e9eaeb; }
  .meta, .eyebrow, footer { color: #9a9fa8; }
  footer { border-top-color: #2a2e35; }
  .content blockquote { border-left-color: #454b54; color: #c3c8d0; }
  .content pre { background: #1b1e22; border-color: #2a2e35; }
  .content a { color: #7dd3fc; }
  .content hr { border-top-color: #2a2e35; }
}
@media print {
  body { background: #ffffff; color: #111111; }
  article { max-width: none; padding: 0; }
}
`;

  function escapeHtmlText(value) {
    return String(value || "").replace(/[&<>"']/g, (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])
    );
  }

  function buildExportHtml(content) {
    const displayName = printShortName();
    const heading = displayName ? `${symbol} ${displayName}` : symbol;
    const title = `${heading} 投資筆記 ${date}`;
    const bodyHtml = renderMarkdownForPrint(content);
    return (
      `<!DOCTYPE html>\n<html lang="zh-Hant">\n<head>\n` +
      `<meta charset="utf-8">\n` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
      `<meta name="color-scheme" content="light dark">\n` +
      `<title>${escapeHtmlText(title)}</title>\n` +
      `<style>${EXPORT_HTML_CSS}</style>\n` +
      `</head>\n<body>\n<article>\n<header>\n` +
      `<div class="eyebrow">VPA-OBSERVER · 投資筆記</div>\n` +
      `<h1>${escapeHtmlText(heading)}</h1>\n` +
      `<div class="meta">${escapeHtmlText(formatDateLabel(date))}</div>\n` +
      `</header>\n<div class="content">\n${bodyHtml}\n</div>\n` +
      `<footer>VPA-Observer 匯出 · ${escapeHtmlText(symbol)} · ${escapeHtmlText(date)}</footer>\n` +
      `</article>\n</body>\n</html>\n`
    );
  }

  function downloadExportHtml(content) {
    exportingPdf = true;
    setExportBusy(true);
    try {
      const html = buildExportHtml(content);
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const displayName = printShortName();
      const link = document.createElement("a");
      link.href = url;
      link.download = displayName
        ? `${symbol} ${displayName} 投資筆記 ${date}.html`
        : `${symbol} 投資筆記 ${date}.html`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      showToast("HTML 已下載，可傳給家人用手機瀏覽器開啟");
    } catch (err) {
      showToast(`匯出 HTML 失敗：${err.message}`);
    } finally {
      exportingPdf = false;
      setExportBusy(false);
    }
  }

  async function exportNoteAsPdf() {
    if (exportingPdf) return;
    if (!loaded) {
      showToast("筆記載入中，請稍候再匯出");
      return;
    }
    if (conflict) {
      showToast("請先解決版本衝突，再匯出");
      return;
    }
    if (!el.printRoot || !el.exportMenu) {
      showToast("匯出元件未載入，請重新整理頁面");
      return;
    }
    if (hasUnsavedChanges() || saving) {
      const saved = await ensureCurrentNoteSaved();
      if (!saved) {
        showToast("目前內容尚未儲存，已取消匯出");
        return;
      }
    }
    const content = getContent();
    if (!content.trim()) {
      showToast("這篇筆記還沒有內容，無法匯出");
      return;
    }
    setExportBusy(true);
    let recommended = "portrait";
    try {
      recommended = await recommendPrintOrientation(content);
    } catch (_) {
      recommended = "portrait";
    }
    setExportBusy(false);
    openExportMenu(recommended);
    // 選單的兩個按鈕在 setupPdfExport 透過 pending 內容取回最新編輯內容。
    pendingExportContent = content;
  }

  function setupPdfExport() {
    if (!el.exportPdf) return;
    el.exportPdf.addEventListener("click", () => {
      if (!el.exportMenu || el.exportMenu.classList.contains("hidden")) {
        exportNoteAsPdf();
      } else {
        hideExportMenu();
      }
    });
    const resolveExportContent = () => {
      const current = getContent();
      return current.trim() ? current : pendingExportContent;
    };
    const choose = (orientation) => {
      const content = resolveExportContent();
      hideExportMenu();
      if (!content.trim()) {
        showToast("這篇筆記還沒有內容，無法匯出");
        return;
      }
      performPrint(orientation, content);
    };
    if (el.exportHtml) {
      el.exportHtml.addEventListener("click", () => {
        const content = resolveExportContent();
        hideExportMenu();
        if (!content.trim()) {
          showToast("這篇筆記還沒有內容，無法匯出");
          return;
        }
        downloadExportHtml(content);
      });
    }
    if (el.exportPortrait) {
      el.exportPortrait.addEventListener("click", () =>
        choose("portrait")
      );
    }
    if (el.exportLandscape) {
      el.exportLandscape.addEventListener("click", () =>
        choose("landscape")
      );
    }
    if (el.exportMenuBackdrop) {
      el.exportMenuBackdrop.addEventListener("click", hideExportMenu);
    }
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") hideExportMenu();
    });
    window.addEventListener("resize", hideExportMenu);
  }

  // In-place note switch used by the chart stars: save the open note, load
  // the target date into the left editor, and only then move `date` over so a
  // failed load leaves the current note (and its save URL) untouched.
  async function switchNoteDate(targetDate) {
    if (!isValidDate(targetDate) || targetDate === date) return false;
    if (!loaded) {
      showToast("筆記載入中，請稍候再切換");
      return false;
    }
    const seq = ++noteSwitchSeq;
    if (conflict) {
      showToast("請先解決版本衝突，再切換筆記");
      return false;
    }
    if (hasUnsavedChanges() || saving) {
      const saved = await ensureCurrentNoteSaved();
      if (seq !== noteSwitchSeq) return false;
      if (!saved) {
        showToast("目前內容尚未儲存，已取消切換");
        return false;
      }
    }

    const targetUrl = `/api/notes/${encodeURIComponent(symbol)}/${encodeURIComponent(
      targetDate
    )}`;
    let fresh;
    try {
      fresh = await apiFetch(targetUrl);
    } catch (err) {
      if (seq === noteSwitchSeq) {
        showToast(`載入 ${formatDateLabel(targetDate)} 筆記失敗：${err.message}`);
      }
      return false;
    }
    if (seq !== noteSwitchSeq) return false;
    // Typed while the target was loading: keep the edits, abort the switch.
    if (hasUnsavedChanges() || saving || conflict) {
      showToast("目前內容尚未儲存，已取消切換");
      return false;
    }

    date = targetDate;
    saveUrl = targetUrl;
    data = fresh;
    revision = fresh.revision || "";
    lastSaved = fresh.content || "";
    dirty = false;
    applyServerAnnotations(fresh.annotations);
    setEditorValue(fresh.content || "");
    updateHeader();
    updateDateSelect(data.notes || []);
    updateStatsNow();
    setStatus(
      "saved",
      data.exists ? "已載入，可直接編輯" : "尚未新增內容，開始輸入即建立"
    );
    window.history.replaceState(null, "", editorUrlFor(targetDate));
    if (chartApi && typeof chartApi.setNoteDate === "function") {
      chartApi.setNoteDate(date);
    }
    if (chartApi && typeof chartApi.setNotes === "function") {
      chartApi.setNotes(data.notes || []);
    }
    if (isMobileLayout()) closeChartOverlay();
    return true;
  }

  // ---------------- 線圖右鍵選單：編輯／刪除該 K 棒日期的投資筆記 ----------------
  function focusEditor() {
    if (usingFallback) el.fallback.focus();
    else if (editorApi) editorApi.focus();
  }

  function hideNoteChartMenu() {
    if (!el.chartMenu) return;
    el.chartMenu.classList.add("hidden");
    el.chartMenuBackdrop.classList.add("hidden");
    noteMenuTarget = null;
    if (el.chartMenu.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  }

  function openNoteChartMenu(clientX, clientY, target) {
    if (!el.chartMenu || !target || !isValidDate(target.date)) return false;
    // Snapshot primitives only: the chart's note list may refresh while the
    // menu is open, and the actions below re-check against live state.
    noteMenuTarget = {
      date: target.date,
      barDate: target.barDate || target.date,
      interval: target.interval || chartInterval,
      metaDate: target.meta ? target.meta.date : null,
      metaTitle: (target.meta && target.meta.title) || "",
      metaCount: Array.isArray(target.metas)
        ? target.metas.length
        : target.meta
          ? 1
          : 0,
    };
    const metaExists = !!noteMenuTarget.metaDate;

    el.chartMenuTitle.textContent = formatDateLabel(noteMenuTarget.date);
    const bits = [symbol];
    if (noteMenuTarget.metaTitle) bits.push(noteMenuTarget.metaTitle);
    if (noteMenuTarget.date === date) {
      bits.push("目前開啟中");
    } else if (!metaExists) {
      bits.push("尚無筆記，編輯即新增");
    } else if (noteMenuTarget.metaCount > 1) {
      const unit = noteMenuTarget.interval === "1mo" ? "月" : "週";
      bits.push(`此${unit}共 ${noteMenuTarget.metaCount} 篇，將操作最新一篇`);
    } else {
      bits.push("已有筆記");
    }
    el.chartMenuSub.textContent = bits.join(" · ");
    el.chartMenuEdit.disabled = false;
    el.chartMenuDelete.disabled = !metaExists;

    el.chartMenu.classList.remove("hidden");
    el.chartMenuBackdrop.classList.remove("hidden");
    el.chartMenu.style.visibility = "hidden";
    el.chartMenu.style.left = "0px";
    el.chartMenu.style.top = "0px";

    const width = el.chartMenu.offsetWidth;
    const height = el.chartMenu.offsetHeight;
    const gap = 6;
    let left = clientX + gap;
    let top = clientY + gap;
    if (left + width > window.innerWidth - 8) left = clientX - width - gap;
    if (top + height > window.innerHeight - 8) top = clientY - height - gap;
    left = Math.max(8, Math.min(window.innerWidth - width - 8, left));
    top = Math.max(8, Math.min(window.innerHeight - height - 8, top));
    el.chartMenu.style.left = `${Math.round(left)}px`;
    el.chartMenu.style.top = `${Math.round(top)}px`;
    el.chartMenu.style.visibility = "";
    setTimeout(() => el.chartMenuEdit.focus(), 0);
    return true;
  }

  async function editNoteChartTarget() {
    const target = noteMenuTarget;
    if (!target) return;
    hideNoteChartMenu();
    if (!loaded) {
      showToast("筆記載入中，請稍候再試");
      return;
    }
    if (target.date === date) {
      if (isMobileLayout()) closeChartOverlay();
      focusEditor();
      return;
    }
    await switchNoteDate(target.date);
  }

  async function deleteNoteChartTarget() {
    const target = noteMenuTarget;
    if (!target || !target.metaDate) return;
    if (!loaded) {
      showToast("筆記載入中，請稍候再試");
      return;
    }
    const label = `${symbol} ${formatDateLabel(target.date)}`;
    if (!window.confirm(`確定刪除 ${label} 的投資筆記？\n此動作無法復原。`)) return;
    hideNoteChartMenu();
    if (conflict) {
      showToast("請先解決版本衝突，再刪除筆記");
      return;
    }
    if (hasUnsavedChanges() || saving) {
      const saved = await ensureCurrentNoteSaved();
      if (!saved) {
        showToast("目前內容尚未儲存，已取消刪除");
        return;
      }
    }
    const deletingCurrent = target.date === date;
    try {
      const res = await apiFetch(
        `/api/notes/${encodeURIComponent(symbol)}/${encodeURIComponent(target.date)}`,
        { method: "DELETE" }
      );
      if (!res.deleted) {
        if (deletingCurrent) {
          await reloadLatestSection();
        } else {
          if (data) data = Object.assign({}, data, { notes: res.notes || [] });
          updateDateSelect(res.notes || []);
          if (chartApi && typeof chartApi.setNotes === "function") {
            chartApi.setNotes(res.notes || []);
          }
        }
        showToast("找不到該日筆記，已重新整理");
        return;
      }

      const notes = res.notes || [];
      if (!deletingCurrent) {
        if (data) {
          data = Object.assign({}, data, {
            notes,
            updated_at: res.updated_at,
            file_size: res.file_size || 0,
          });
        }
        updateDateSelect(notes);
        if (chartApi && typeof chartApi.setNotes === "function") {
          chartApi.setNotes(notes);
        }
      } else {
        // Clear the editor synchronously before any await, so a pending
        // autosave cannot recreate the just-deleted note. Then reload the
        // empty section to pick up its (empty) revision.
        clearTimeout(saveTimer);
        saveTimer = null;
        clearTimeout(retryTimer);
        retryTimer = null;
        revision = "";
        lastSaved = "";
        dirty = false;
        setEditorValue("");
        let fresh = null;
        try {
          fresh = await apiFetch(saveUrl);
        } catch (_) {
          fresh = null;
        }
        if (fresh && date === target.date) {
          const keptTyping =
            dirty ||
            saving ||
            conflict ||
            !annotationsEqual(annotations, lastSavedAnnotations) ||
            getContent() !== (fresh.content || "");
          data = Object.assign({}, data, fresh);
          if (!keptTyping) {
            revision = fresh.revision || "";
            lastSaved = fresh.content || "";
            applyServerAnnotations(fresh.annotations);
            updateHeader();
            updateStatsNow();
            setStatus(
              "saved",
              fresh.exists ? "已載入，可直接編輯" : "尚未新增內容，開始輸入即建立"
            );
          } else {
            updateHeader();
          }
          updateDateSelect(fresh.notes || notes);
          if (chartApi && typeof chartApi.setNotes === "function") {
            chartApi.setNotes(fresh.notes || notes);
          }
          if (chartApi && typeof chartApi.setNoteDate === "function") {
            chartApi.setNoteDate(date);
          }
        } else {
          data = Object.assign({}, data, {
            exists: false,
            content: "",
            annotations: [],
            title: "",
            notes,
            updated_at: res.updated_at,
            file_size: res.file_size || 0,
          });
          lastSavedAnnotations = [];
          if (chartApi && typeof chartApi.setAnnotations === "function") {
            chartApi.setAnnotations(annotations);
          }
          updateHeader();
          updateDateSelect(notes);
          updateStatsNow();
          setStatus("saved", "尚未新增內容，開始輸入即建立");
          if (chartApi && typeof chartApi.setNotes === "function") {
            chartApi.setNotes(notes);
          }
          if (chartApi && typeof chartApi.setNoteDate === "function") {
            chartApi.setNoteDate(date);
          }
        }
      }
      broadcast("delete", target.date);
      showToast(`已刪除 ${label} 的投資筆記`);
    } catch (err) {
      showToast(`刪除筆記失敗：${err.message}`);
    }
  }

  function setupNoteChartMenu() {
    if (!el.chartMenu) return;
    el.chartMenuEdit.addEventListener("click", () => {
      editNoteChartTarget();
    });
    el.chartMenuDelete.addEventListener("click", () => {
      deleteNoteChartTarget();
    });
    el.chartMenuBackdrop.addEventListener("click", hideNoteChartMenu);
    el.chartMenuBackdrop.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      hideNoteChartMenu();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") hideNoteChartMenu();
    });
    window.addEventListener("resize", hideNoteChartMenu);
  }

  // ---------------- 時間區間定位／插入：日曆＋文字輸入對話框 ----------------
  // 日曆欄位與文字欄位互相同步；文字欄接受純區間、[簡潔]、[[Wiki]] 與標準
  // Markdown 連結四種寫法（解析見 chart-range.js）。插入模式把選定格式的
  // token 放進游標處，接著直接把右側線圖定位到該區間讓使用者當場確認。
  function shiftISODateMonths(iso, months) {
    const [year, month, day] = String(iso || "").split("-").map(Number);
    const target = new Date(Date.UTC(year, month - 1 + months, 1));
    const daysInMonth = new Date(
      Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)
    ).getUTCDate();
    const clampedDay = Math.min(day, daysInMonth);
    return `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
  }

  function selectedRangeFormat() {
    const checked = document.querySelector('input[name="note-range-format"]:checked');
    return checked ? checked.value : "bare";
  }

  function effectiveChartRange() {
    const textValue = el.rangeText ? el.rangeText.value.trim() : "";
    if (textValue) {
      const parsed = parseChartRangeText(textValue);
      if (!parsed) {
        return {
          error: "文字無法解析，請輸入如 2024-04-24~2025-07-18（也接受 [2024/04/24-2025/07/18]）",
        };
      }
      return { from: parsed.from, to: parsed.to };
    }
    const from = el.rangeFrom ? el.rangeFrom.value : "";
    const to = el.rangeTo ? el.rangeTo.value : "";
    if (!from || !to) return { error: "請用日曆選起訖日期，或在文字欄輸入區間" };
    if (!isValidDate(from) || !isValidDate(to)) {
      return { error: "日期不正確（可能不存在，如 2 月 30 日）" };
    }
    if (from > to) return { error: "起始日期必須早於或等於結束日期" };
    return { from, to };
  }

  function refreshRangeDialogPreview() {
    if (!el.rangePreview) return;
    const eff = effectiveChartRange();
    el.rangeError.textContent = eff.error || "";
    if (!eff.from) {
      el.rangePreview.textContent =
        rangeDialogMode === "insert" ? "將插入：尚未選定區間" : "尚未選定區間";
      el.rangePreview.classList.add("is-empty");
      return;
    }
    el.rangePreview.classList.remove("is-empty");
    el.rangePreview.textContent =
      rangeDialogMode === "insert"
        ? `將插入：${formatChartRangeToken(eff.from, eff.to, selectedRangeFormat())}`
        : `將定位：${eff.from} ~ ${eff.to}`;
  }

  function syncRangeTextFromDates() {
    const from = el.rangeFrom.value;
    const to = el.rangeTo.value;
    if (DATE_RE.test(from) && DATE_RE.test(to)) {
      el.rangeText.value = `${from}~${to}`;
    }
    refreshRangeDialogPreview();
  }

  function syncRangeDatesFromText() {
    const parsed = parseChartRangeText(el.rangeText.value);
    if (parsed) {
      el.rangeFrom.value = parsed.from;
      el.rangeTo.value = parsed.to;
    }
    refreshRangeDialogPreview();
  }

  function openNoteRangeDialog(mode) {
    if (!el.rangeDialog || !el.rangeBackdrop) {
      showToast("區間定位元件未載入，請重新整理頁面");
      return;
    }
    rangeDialogReturnFocus = document.activeElement;
    rangeDialogMode = mode === "insert" ? "insert" : "jump";
    el.rangeTitle.textContent =
      rangeDialogMode === "insert" ? "插入時間區間連結" : "定位時間區間";
    if (el.rangeApply) {
      el.rangeApply.textContent =
        rangeDialogMode === "insert" ? "插入並定位" : "定位到區間";
    }
    if (el.rangeFormatRow) {
      el.rangeFormatRow.classList.toggle("hidden", rangeDialogMode !== "insert");
    }

    let initial = null;
    if (editorApi && typeof editorApi.getChartRangeAtCursor === "function") {
      initial = editorApi.getChartRangeAtCursor();
    }
    if (!initial) {
      const barRange =
        chartApi && typeof chartApi.getBarDateRange === "function"
          ? chartApi.getBarDateRange()
          : null;
      const endISO = (barRange && barRange.toDate) || date;
      initial = { from: shiftISODateMonths(endISO, -3), to: endISO };
    }
    el.rangeFrom.value = initial.from;
    el.rangeTo.value = initial.to;
    el.rangeText.value = formatChartRangeCore(initial.from, initial.to);
    el.rangeError.textContent = "";

    el.rangeBackdrop.classList.remove("hidden");
    el.rangeDialog.classList.remove("hidden");
    refreshRangeDialogPreview();
    if (el.rangeFrom) el.rangeFrom.focus();
  }

  function closeNoteRangeDialog() {
    if (el.rangeBackdrop) el.rangeBackdrop.classList.add("hidden");
    if (el.rangeDialog) el.rangeDialog.classList.add("hidden");
    const target = rangeDialogReturnFocus;
    rangeDialogReturnFocus = null;
    if (target && typeof target.focus === "function") {
      try {
        target.focus();
        return;
      } catch (_) {}
    }
    focusEditor();
  }

  function insertRangeIntoFallback(text) {
    const ta = el.fallback;
    const caret = ta.selectionStart != null ? ta.selectionStart : ta.value.length;
    const lineStart = ta.value.lastIndexOf("\n", caret - 1) + 1;
    const nextBreak = ta.value.indexOf("\n", caret);
    const lineEnd = nextBreak < 0 ? ta.value.length : nextBreak;
    const line = ta.value.slice(lineStart, lineEnd);
    const token = chartRangeTokenAtOffset(findChartRangeTokens(line), caret - lineStart);
    let from;
    let to;
    if (token) {
      from = lineStart + token.index;
      to = lineStart + token.end;
    } else {
      from = ta.selectionStart != null ? ta.selectionStart : caret;
      to = ta.selectionEnd != null ? ta.selectionEnd : caret;
    }
    ta.value = ta.value.slice(0, from) + text + ta.value.slice(to);
    const pos = from + text.length;
    ta.selectionStart = pos;
    ta.selectionEnd = pos;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.focus();
  }

  function applyNoteRangeDialog() {
    const eff = effectiveChartRange();
    if (eff.error) {
      if (el.rangeError) el.rangeError.textContent = eff.error;
      const focusTarget = el.rangeText.value.trim() ? el.rangeText : el.rangeFrom;
      if (focusTarget) focusTarget.focus();
      return;
    }
    const mode = rangeDialogMode;
    if (mode === "insert") {
      const token = formatChartRangeToken(eff.from, eff.to, selectedRangeFormat());
      if (!token) return;
      if (usingFallback) {
        insertRangeIntoFallback(token);
      } else if (editorApi && typeof editorApi.insertChartRange === "function") {
        editorApi.insertChartRange(token);
      } else {
        showToast("編輯器尚未載入，無法插入區間連結");
        return;
      }
    }
    closeNoteRangeDialog();
    jumpChartToRange({ from: eff.from, to: eff.to });
  }

  async function jumpChartToRange(range) {
    if (!range || !range.from || !range.to) return;
    if (!chartApi || typeof chartApi.jumpToDateRange !== "function") {
      showToast("線圖尚未載入，無法定位");
      return;
    }
    // 手機版線圖是全螢幕覆蓋層、桌面版可能被收合：先把圖叫出來再定位，
    // 否則定位發生在看不見的畫面上，使用者會以為沒有反應。
    if (isMobileLayout()) openChartOverlay();
    else if (el.workspace.classList.contains("chart-collapsed")) setChartCollapsed(false);
    if (chartLoading) {
      showToast("線圖載入中，請稍候再定位");
      return;
    }
    let res;
    try {
      res = await chartApi.jumpToDateRange(range.from, range.to);
    } catch (err) {
      showToast(`定位失敗：${err.message}`);
      return;
    }
    if (res && res.ok) {
      const clamped = res.fromDate !== range.from || res.toDate !== range.to;
      showToast(
        clamped
          ? `已定位到 ${res.fromDate} ~ ${res.toDate}（指定區間無交易日或超出資料範圍，已就近夾擠）`
          : `已定位到 ${range.from} ~ ${range.to}`
      );
      return;
    }
    if (res && res.reason === "loading") {
      showToast("線圖載入中，請稍候再定位");
    } else if (res && res.reason === "no-data") {
      const loaded = res.range;
      showToast(
        loaded
          ? `此區間沒有 ${symbol} 的 K 棒資料（已載入 ${loaded.fromDate} ~ ${loaded.toDate}）`
          : `此區間沒有 ${symbol} 的 K 棒資料`
      );
    } else if (res && res.reason === "invalid") {
      showToast(`區間無效：${range.from} ~ ${range.to}`);
    }
    // stale：定位期間切了週期或同步，畫面已在別的資料上，靜默不提示
  }

  function setupRangeDialog() {
    if (!el.rangeDialog) return;
    const onDateInput = () => {
      if (DATE_RE.test(el.rangeFrom.value) && DATE_RE.test(el.rangeTo.value)) {
        syncRangeTextFromDates();
      } else {
        refreshRangeDialogPreview();
      }
    };
    el.rangeFrom.addEventListener("input", onDateInput);
    el.rangeFrom.addEventListener("change", onDateInput);
    el.rangeTo.addEventListener("input", onDateInput);
    el.rangeTo.addEventListener("change", onDateInput);
    el.rangeText.addEventListener("input", syncRangeDatesFromText);
    el.rangeText.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        applyNoteRangeDialog();
      }
    });
    document
      .querySelectorAll('input[name="note-range-format"]')
      .forEach((radio) => radio.addEventListener("change", refreshRangeDialogPreview));
    if (el.rangePresets) {
      el.rangePresets.addEventListener("click", (event) => {
        const btn = event.target.closest("button[data-preset]");
        if (!btn) return;
        const barRange =
          chartApi && typeof chartApi.getBarDateRange === "function"
            ? chartApi.getBarDateRange()
            : null;
        const endISO = (barRange && barRange.toDate) || date;
        let fromISO = endISO;
        if (btn.dataset.preset === "1m") fromISO = shiftISODateMonths(endISO, -1);
        else if (btn.dataset.preset === "3m") fromISO = shiftISODateMonths(endISO, -3);
        else if (btn.dataset.preset === "6m") fromISO = shiftISODateMonths(endISO, -6);
        else if (btn.dataset.preset === "ytd") fromISO = `${endISO.slice(0, 4)}-01-01`;
        el.rangeFrom.value = fromISO;
        el.rangeTo.value = endISO;
        syncRangeTextFromDates();
      });
    }
    if (el.rangeApply) el.rangeApply.addEventListener("click", applyNoteRangeDialog);
    if (el.rangeCancel) el.rangeCancel.addEventListener("click", closeNoteRangeDialog);
    if (el.rangeClose) el.rangeClose.addEventListener("click", closeNoteRangeDialog);
    if (el.rangeBackdrop) el.rangeBackdrop.addEventListener("click", closeNoteRangeDialog);
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (el.rangeDialog.classList.contains("hidden")) return;
      closeNoteRangeDialog();
    });
  }

  function insertIntoFallback(text) {
    const pos = el.fallback.selectionEnd ?? el.fallback.value.length;
    el.fallback.value =
      el.fallback.value.slice(0, pos) + text + el.fallback.value.slice(pos);
    const caret = pos + text.length;
    el.fallback.selectionStart = caret;
    el.fallback.selectionEnd = caret;
    el.fallback.dispatchEvent(new Event("input", { bubbles: true }));
  }

  // 純文字備援的原樣插入，規則與編輯器的 insertVerbatim() 相同：不補換行，游標移到圖後的下一段
  function insertVerbatimIntoFallback(text) {
    const ta = el.fallback;
    const pos = ta.selectionEnd ?? ta.value.length;
    ta.value = ta.value.slice(0, pos) + text + ta.value.slice(pos);
    const caret = nextParagraphOffset(ta.value, pos + text.length);
    ta.selectionStart = caret;
    ta.selectionEnd = caret;
    ta.focus();
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("讀取圖片失敗"));
      reader.readAsDataURL(blob);
    });
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("解碼圖片失敗"));
      image.src = src;
    });
  }

  async function compressImageBlob(blob) {
    const original = await blobToDataUrl(blob);
    if (blob.type === "image/svg+xml" || blob.type === "image/gif") {
      return original;
    }
    const image = await loadImage(original);
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(width, height));
    if (scale === 1 && blob.size <= 180 * 1024) return original;

    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return original;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

    let encoded = canvas.toDataURL("image/webp", IMAGE_QUALITY);
    if (!encoded.startsWith("data:image/webp")) {
      encoded = canvas.toDataURL("image/jpeg", IMAGE_QUALITY);
    }
    if (!encoded || encoded.length >= original.length) return original;
    return encoded;
  }

  // verbatim 只給線圖「使用」：原樣插在游標處、不自動補換行（要不要分段由使用者決定）；
  // 貼上與拖放的圖片仍各自獨立成段
  async function insertImageBlob(blob, label = "貼圖", { verbatim = false } = {}) {
    if (!blob) return;
    setStatus("saving", "圖片壓縮中…");
    try {
      const dataUrl = await compressImageBlob(blob);
      const alt = String(label || "貼圖").replace(/[\[\]\n]/g, " ").trim() || "貼圖";
      const md = `![${alt}](${dataUrl})`;
      if (usingFallback) {
        if (verbatim) insertVerbatimIntoFallback(md);
        else insertIntoFallback(`\n\n${md}\n\n`);
      } else if (editorApi) {
        if (verbatim) editorApi.insertVerbatim(md);
        else editorApi.insert(md);
      }
      showToast("圖片已壓縮並嵌入筆記");
    } catch (err) {
      showToast(`圖片處理失敗：${err.message}`);
    } finally {
      if (!saving && !hasUnsavedChanges()) setStatus("saved", "已載入");
    }
  }

  // 線圖快照兩個出口：「使用」把目前畫面原樣插到筆記游標所在處（走與貼上圖片相同的壓縮嵌入流程，但不補換行），
  // 「複製」把同一張圖以 PNG 原始解析度寫入剪貼簿，供其他工具後製
  function chartReadyForCapture() {
    if (!chartApi || chartCaptureBusy || chartLoading) return false;
    const chartState = chartApi.getState();
    return !!(chartState && Array.isArray(chartState.bars) && chartState.bars.length);
  }

  function updateChartCaptureButtons() {
    const ready = chartReadyForCapture();
    [el.chartCopy, el.chartInsert].forEach((btn) => {
      if (btn) btn.disabled = !ready;
    });
  }

  // 鎖定頁面：調整好的時間窗與 K 棒寬度不再被誤觸拖曳或縮放推走，狀態記在瀏覽器偏好
  function updateChartLockButton() {
    if (!el.chartLock) return;
    el.chartLock.classList.toggle("is-locked", chartLocked);
    el.chartLock.setAttribute("aria-pressed", chartLocked ? "true" : "false");
    el.chartLock.textContent = chartLocked ? "🔒 鎖定頁面" : "🔓 鎖定頁面";
    el.chartLock.title = chartLocked
      ? "頁面已鎖定（拖曳平移、滾輪與雙指縮放、座標軸拖曳、方向鍵平移停用），點擊解鎖"
      : "鎖住目前的時間窗與 K 棒寬度，避免誤觸拖曳或縮放推走畫面";
  }

  function setChartLocked(locked, persist = true) {
    chartLocked = !!locked;
    updateChartLockButton();
    if (chartApi) chartApi.setLocked(chartLocked);
    if (persist) writePref(CHART_LOCK_PREF_KEY, chartLocked ? "1" : "0");
  }

  async function copyChartSnapshot() {
    if (!chartReadyForCapture()) {
      showToast("線圖尚未載入完成，無法複製");
      return;
    }
    chartCaptureBusy = true;
    updateChartCaptureButtons();
    try {
      if (
        !navigator.clipboard ||
        typeof navigator.clipboard.write !== "function" ||
        typeof ClipboardItem === "undefined"
      ) {
        throw new Error("此瀏覽器或連線環境不支援圖片剪貼簿");
      }
      const blob = await chartApi.getSnapshotBlob("image/png");
      if (!blob) throw new Error("線圖快照產生失敗");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      showToast("線圖已複製到剪貼簿，可貼到其他工具後製");
    } catch (err) {
      showToast(`線圖複製失敗：${err && err.message ? err.message : err}`);
    } finally {
      chartCaptureBusy = false;
      updateChartCaptureButtons();
    }
  }

  async function insertChartSnapshot() {
    if (!chartReadyForCapture()) {
      showToast("線圖尚未載入完成，無法貼入");
      return;
    }
    chartCaptureBusy = true;
    updateChartCaptureButtons();
    try {
      const blob = await chartApi.getSnapshotBlob("image/png");
      if (!blob) {
        showToast("線圖快照產生失敗");
        return;
      }
      await insertImageBlob(blob, `${symbol}線圖`, { verbatim: true });
      // 手機版線圖是全螢幕覆蓋層，貼入後關閉它讓使用者直接看到圖在內文裡的位置
      if (isMobileLayout()) closeChartOverlay();
    } finally {
      chartCaptureBusy = false;
      updateChartCaptureButtons();
    }
  }

  function initFallback(reason = "") {
    usingFallback = true;
    editorApi = null;
    el.editorHost.classList.add("hidden");
    el.fallback.classList.remove("hidden");
    el.toolbar.classList.add("is-disabled");
    el.fallback.value = lastSaved;
    el.fallback.addEventListener("input", markDirty);

    el.fallback.addEventListener("paste", async (event) => {
      const items = event.clipboardData && event.clipboardData.items;
      if (!items) return;
      for (const item of items) {
        if (!item.type || !item.type.startsWith("image/")) continue;
        event.preventDefault();
        const blob = item.getAsFile();
        if (blob) await insertImageBlob(blob);
        return;
      }
    });

    el.fallback.addEventListener("dragover", (event) => event.preventDefault());
    el.fallback.addEventListener("drop", async (event) => {
      const files = event.dataTransfer && event.dataTransfer.files;
      if (!files || !files.length) return;
      const image = Array.from(files).find((file) =>
        file.type.startsWith("image/")
      );
      if (!image) return;
      event.preventDefault();
      await insertImageBlob(image, image.name);
    });

    // 純文字模式同樣支援選取包覆：[、] 包括號，* 包斜體，_ 包底線，Ctrl/Cmd+B/I/U 比照預覽模式
    el.fallback.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      const ta = el.fallback;
      const from = ta.selectionStart != null ? ta.selectionStart : ta.value.length;
      const to = ta.selectionEnd != null ? ta.selectionEnd : from;
      const mod = event.ctrlKey || event.metaKey;
      let pair = null;
      let sample = "文字";
      if (mod && event.key.toLowerCase() === "b") {
        pair = ["**", "**"];
        sample = "粗體";
      } else if (mod && event.key.toLowerCase() === "i") {
        pair = ["*", "*"];
        sample = "斜體";
      } else if (mod && event.key.toLowerCase() === "u") {
        pair = ["<u>", "</u>"];
        sample = "底線文字";
      } else if (!mod && !event.altKey && (event.key === "[" || event.key === "]")) {
        pair = ["[", "]"];
      } else if (!mod && !event.altKey && event.key === "*") {
        pair = ["*", "*"];
      } else if (!mod && !event.altKey && event.key === "_") {
        pair = ["<u>", "</u>"];
      }
      if (!pair) return;
      if (!mod && from === to) return;
      event.preventDefault();
      const selected = ta.value.slice(from, to) || sample;
      const insert = pair[0] + selected + pair[1];
      ta.value = ta.value.slice(0, from) + insert + ta.value.slice(to);
      const caret = from + insert.length;
      ta.selectionStart = caret;
      ta.selectionEnd = caret;
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // 純文字模式沒有上色高亮，但雙擊仍可定位「游標所在行」的有效區間
    el.fallback.addEventListener("dblclick", () => {
      const caret = el.fallback.selectionStart;
      if (caret == null) return;
      const lineStart = el.fallback.value.lastIndexOf("\n", caret - 1) + 1;
      const nextBreak = el.fallback.value.indexOf("\n", caret);
      const lineEnd = nextBreak < 0 ? el.fallback.value.length : nextBreak;
      const line = el.fallback.value.slice(lineStart, lineEnd);
      const token = chartRangeTokenAtOffset(findChartRangeTokens(line), caret - lineStart);
      if (token) jumpChartToRange({ from: token.from, to: token.to });
    });

    showToast(
      reason
        ? `即時預覽載入失敗，已切換為 Markdown 純文字模式（${reason}）`
        : "即時預覽載入失敗，已切換為 Markdown 純文字模式"
    );
  }

  async function initEditor() {
    try {
      const mod = await import(`/static/note-editor.js?v=${VERSION}`);
      editorApi = mod.createNoteEditor({
        parent: el.editorHost,
        value: lastSaved,
        onChange: () => markDirty(),
        onChartRangeJump: (range) => jumpChartToRange(range),
      });
      usingFallback = false;
      el.editorHost.classList.remove("hidden");
      el.fallback.classList.add("hidden");
      el.toolbar.classList.remove("is-disabled");

      // Paste / drop images anywhere in the editor. Capture phase so the
      // editor's own paste handler never inserts the clipboard HTML as well.
      el.editorHost.addEventListener(
        "paste",
        async (event) => {
          const items = event.clipboardData && event.clipboardData.items;
          if (!items) return;
          for (const item of items) {
            if (!item.type || !item.type.startsWith("image/")) continue;
            event.preventDefault();
            event.stopPropagation();
            const blob = item.getAsFile();
            if (blob) await insertImageBlob(blob);
            return;
          }
        },
        true
      );
      el.editorHost.addEventListener(
        "dragover",
        (event) => {
          if (
            event.dataTransfer &&
            Array.from(event.dataTransfer.types || []).includes("Files")
          ) {
            event.preventDefault();
          }
        },
        true
      );
      el.editorHost.addEventListener(
        "drop",
        async (event) => {
          const files = event.dataTransfer && event.dataTransfer.files;
          if (!files || !files.length) return;
          const image = Array.from(files).find((file) =>
            file.type.startsWith("image/")
          );
          if (!image) return;
          event.preventDefault();
          event.stopPropagation();
          await insertImageBlob(image, image.name);
        },
        true
      );

      const storedMode = readPref(MODE_PREF_KEY);
      setEditorMode(storedMode === "source" ? "source" : "live", false, false);

      // Keep the caret at the end without scrolling the reader to the bottom.
      window.setTimeout(() => {
        try {
          editorApi.moveToEnd(false);
        } catch (_) {}
      }, 60);
      return true;
    } catch (err) {
      initFallback(err && err.message ? err.message : "");
      return false;
    }
  }

  function readPref(key) {
    try {
      return localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function writePref(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (_) {}
  }

  function setEditorMode(mode, persist = true, focusEditor = true) {
    const next = mode === "source" ? "source" : "live";
    if (editorApi) editorApi.setMode(next, focusEditor);
    el.editorHost.classList.toggle("is-source", next === "source");
    el.modeSwitch.querySelectorAll("button").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.mode === next);
    });
    if (persist) writePref(MODE_PREF_KEY, next);
  }

  function isMobileLayout() {
    return window.matchMedia(MOBILE_QUERY).matches;
  }

  function openChartOverlay() {
    el.workspace.classList.remove("chart-collapsed");
    el.chartPane.classList.add("open");
    document.body.classList.add("note-chart-open");
    el.chartToggle.setAttribute("aria-pressed", "true");
    scheduleChartResize(260);
  }

  function closeChartOverlay() {
    el.chartPane.classList.remove("open");
    document.body.classList.remove("note-chart-open");
    el.chartToggle.setAttribute("aria-pressed", "false");
    scheduleChartResize(60);
  }

  function setChartCollapsed(collapsed, persist = true) {
    el.workspace.classList.toggle("chart-collapsed", collapsed);
    el.chartToggle.classList.toggle("is-off", collapsed);
    el.chartToggle.setAttribute("aria-pressed", collapsed ? "false" : "true");
    if (persist) writePref(CHART_PREF_KEY, collapsed ? "0" : "1");
    scheduleChartResize(80);
  }

  function toggleChart() {
    if (isMobileLayout()) {
      if (el.chartPane.classList.contains("open")) closeChartOverlay();
      else openChartOverlay();
      return;
    }
    setChartCollapsed(!el.workspace.classList.contains("chart-collapsed"));
  }

  function scheduleChartResize(delay = 100) {
    clearTimeout(chartResizeTimer);
    chartResizeTimer = setTimeout(() => {
      if (chartApi) chartApi.resize();
    }, delay);
  }

  async function loadChartData(interval = chartInterval) {
    if (!chartApi || chartLoading) return;
    hideNoteChartMenu();
    chartLoading = true;
    try {
      const ok = await chartApi.load(symbol, interval, date);
      const chartState = chartApi.getState();
      if (!ok || !Array.isArray(chartState.bars) || !chartState.bars.length) {
        el.chartStatus.classList.remove("hidden");
        el.chartStatus.textContent = "此標的目前沒有線圖資料。";
      }
      if ((!data || !data.name) && chartState.name && !el.name.textContent) {
        el.name.textContent = chartState.name;
        el.name.title = chartState.name;
      }
    } catch (err) {
      el.chartStatus.classList.remove("hidden");
      el.chartStatus.textContent = `線圖載入失敗：${err.message}`;
    } finally {
      chartLoading = false;
      updateChartCaptureButtons();
    }
  }

  async function initChart() {
    if (!window.LightweightCharts) {
      el.chartStatus.classList.remove("hidden");
      el.chartStatus.textContent = "線圖元件載入失敗，仍可正常編輯筆記。";
      return;
    }
    try {
      const mod = await import(`/static/note-chart.js?v=${VERSION}`);
      chartApi = mod.createNoteChart({
        container: el.chartEl,
        vapCanvas: document.getElementById("note-vap-canvas"),
        annotationCanvas: document.getElementById("note-annotation-canvas"),
        legendEl: el.chartLegend,
        readoutEl: el.chartReadout,
        statusEl: el.chartStatus,
        starsEl: el.chartStars,
        onNoteStarSelect: (targetDate) => switchNoteDate(targetDate),
        onNoteContextMenu: (clientX, clientY, target) =>
          openNoteChartMenu(clientX, clientY, target),
        onAnnotationsChange: (next) => onChartAnnotationsChange(next),
        initialWindow: initialChartWindow,
      });
      chartApi.setAnnotations(annotations);
      chartApi.setLocked(chartLocked);
      const collapsed = readPref(CHART_PREF_KEY) === "0";
      setChartCollapsed(collapsed && !isMobileLayout(), false);
      if (isMobileLayout()) {
        el.chartToggle.setAttribute("aria-pressed", "false");
      }
      await loadChartData(chartInterval);
    } catch (err) {
      el.chartStatus.classList.remove("hidden");
      el.chartStatus.textContent = `線圖載入失敗：${err.message}`;
    }
  }

  async function syncChart() {
    if (!chartApi || chartLoading) return;
    el.chartSync.classList.add("is-spinning");
    el.chartStatus.classList.remove("hidden");
    el.chartStatus.textContent = `同步 ${symbol} 最新資料…`;
    try {
      await apiFetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol, full: false }),
      });
      chartLoading = false;
      await loadChartData(chartInterval);
      showToast("線圖資料已同步");
    } catch (err) {
      showToast(`同步失敗：${err.message}`);
    } finally {
      el.chartSync.classList.remove("is-spinning");
    }
  }

  function setupChartControls() {
    el.tfGroup.querySelectorAll("button[data-tf]").forEach((item) => {
      item.classList.toggle("is-active", item.dataset.tf === chartInterval);
    });
    el.chartToggle.addEventListener("click", toggleChart);
    el.chartTogglePane.addEventListener("click", closeChartOverlay);
    el.tfGroup.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-tf]");
      if (!btn) return;
      const tf = btn.dataset.tf;
      if (!tf || tf === chartInterval) return;
      chartInterval = tf;
      el.tfGroup.querySelectorAll("button").forEach((item) => {
        item.classList.toggle("is-active", item === btn);
      });
      loadChartData(tf);
    });
    el.chartSync.addEventListener("click", syncChart);
    chartLocked = readPref(CHART_LOCK_PREF_KEY) === "1";
    updateChartLockButton();
    if (el.chartLock) {
      el.chartLock.addEventListener("click", () => setChartLocked(!chartLocked));
    }
    if (el.chartJump) {
      el.chartJump.addEventListener("click", () => openNoteRangeDialog("jump"));
    }
    if (el.chartCopy) el.chartCopy.addEventListener("click", copyChartSnapshot);
    if (el.chartInsert) el.chartInsert.addEventListener("click", insertChartSnapshot);
    updateChartCaptureButtons();
  }

  function setupToolbar() {
    el.toolbarButtons.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-cmd]");
      if (!btn || !editorApi) return;
      const cmd = btn.dataset.cmd;
      if (cmd === "bold") editorApi.wrap("**", "**", "粗體");
      else if (cmd === "italic") editorApi.wrap("*", "*", "斜體");
      else if (cmd === "strike") editorApi.wrap("~~", "~~", "刪除線");
      else if (cmd === "underline") editorApi.wrap("<u>", "</u>", "底線文字");
      else if (cmd === "code") editorApi.wrap("`", "`", "程式碼");
      else if (cmd === "link") editorApi.link();
      else if (cmd === "chart-range") openNoteRangeDialog("insert");
      else if (cmd === "image") el.imageInput.click();
      else editorApi.block(cmd);
    });

    el.modeSwitch.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-mode]");
      if (!btn) return;
      setEditorMode(btn.dataset.mode, true, false);
    });

    el.imageInput.addEventListener("change", async () => {
      const file = el.imageInput.files && el.imageInput.files[0];
      el.imageInput.value = "";
      if (file) await insertImageBlob(file, file.name);
    });
  }

  function setupShortcuts() {
    document.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (conflict) {
          showToast("請先解決版本衝突");
          return;
        }
        saveNow("manual").then((ok) => {
          if (ok) showToast("已儲存");
        });
      }
    });

    el.dateSelect.addEventListener("change", async () => {
      const target = el.dateSelect.value;
      if (!target || target === date) return;
      el.dateSelect.value = date;
      if (conflict) {
        showToast("請先解決版本衝突，再切換日期");
        return;
      }
      if (!target || !isValidDate(target)) return;
      if (hasUnsavedChanges() || saving) {
        const ok = await saveNow("navigate");
        if (!ok && (hasUnsavedChanges() || saving || conflict)) {
          showToast("目前內容尚未儲存，已取消切換");
          return;
        }
      }
      window.location.href = editorUrlFor(target);
    });

    el.conflictReload.addEventListener("click", reloadLatestSection);
    el.conflictOverwrite.addEventListener("click", async () => {
      hideConflict();
      conflict = false;
      await saveNow("overwrite", true);
    });

    window.addEventListener("beforeunload", (event) => {
      if (hasUnsavedChanges() || saving) {
        event.preventDefault();
        event.returnValue = "";
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (
        document.visibilityState === "hidden" &&
        hasUnsavedChanges() &&
        !saving &&
        !conflict
      ) {
        saveNow("hide");
      }
    });

    window.addEventListener("online", () => {
      if (hasUnsavedChanges() && !conflict && !saving) saveNow("online");
    });

    window.addEventListener("resize", () => {
      clearTimeout(chartResizeTimer);
      chartResizeTimer = setTimeout(() => {
        if (!isMobileLayout() && el.chartPane.classList.contains("open")) {
          closeChartOverlay();
        }
        scheduleChartResize(120);
      }, 160);
    });

    if (typeof window.matchMedia === "function") {
      const mq = window.matchMedia(MOBILE_QUERY);
      const onChange = () => {
        if (!isMobileLayout()) {
          closeChartOverlay();
          setChartCollapsed(readPref(CHART_PREF_KEY) === "0", false);
        } else {
          el.workspace.classList.remove("chart-collapsed");
          el.chartPane.classList.remove("open");
          document.body.classList.remove("note-chart-open");
        }
        scheduleChartResize(200);
      };
      if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
      else if (typeof mq.addListener === "function") mq.addListener(onChange);
    }
  }

  function setupBroadcast() {
    try {
      notesChannel = new BroadcastChannel("vpa-notes");
    } catch (_) {
      notesChannel = null;
    }
  }

  async function boot() {
    if (!SYMBOL_RE.test(symbol)) {
      showFatal("代號格式不正確，請從看盤介面重新開啟投資筆記。");
      return;
    }
    if (!isValidDate(date)) {
      showFatal("日期格式不正確，請從看盤介面重新開啟投資筆記。");
      return;
    }

    el.symbol.textContent = symbol;
    el.name.textContent = nameParam;
    el.dateBadge.textContent = formatDateLabel(date);

    setupChartControls();
    setupToolbar();
    setupRangeDialog();
    setupNoteChartMenu();
    setupPdfExport();
    initChart();

    setStatus("saving", "載入中…");
    try {
      data = await apiFetch(saveUrl);
    } catch (err) {
      showFatal(`載入筆記失敗：${err.message}`);
      return;
    }

    lastSaved = data.content || "";
    revision = data.revision || "";
    applyServerAnnotations(data.annotations);
    updateHeader();
    updateDateSelect(data.notes || []);
    await initEditor();
    updateStatsNow();
    loaded = true;
    setStatus(
      "saved",
      data.exists ? "已載入，可直接編輯" : "尚未新增內容，開始輸入即建立"
    );
  }

  setupBroadcast();
  setupShortcuts();
  boot();
})();
