(() => {
  const SYMBOL_RE = /^[A-Z0-9^][A-Z0-9._^=-]{0,31}$/;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const MAX_IMAGE_DIM = 1600;
  const IMAGE_QUALITY = 0.86;
  const AUTOSAVE_DELAY = 900;
  const LARGE_FILE_BYTES = 8 * 1024 * 1024;
  const VERSION = "20261221g";
  const CHART_PREF_KEY = "vpa-note-chart";
  const MODE_PREF_KEY = "vpa-note-mode";
  const MOBILE_QUERY = "(max-width: 900px)";

  const params = new URLSearchParams(window.location.search);
  const symbol = (params.get("symbol") || "").trim().toUpperCase();
  let date = (params.get("date") || "").trim();
  const market = params.get("market") === "US" ? "US" : "TW";
  const nameParam = (params.get("name") || "").trim().slice(0, 80);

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
    hint: document.getElementById("note-hint"),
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
    tfGroup: document.getElementById("note-tf-group"),
    chartMenu: document.getElementById("note-chart-menu"),
    chartMenuBackdrop: document.getElementById("note-chart-menu-backdrop"),
    chartMenuTitle: document.getElementById("note-chart-menu-title"),
    chartMenuSub: document.getElementById("note-chart-menu-sub"),
    chartMenuEdit: document.getElementById("note-chart-menu-edit"),
    chartMenuDelete: document.getElementById("note-chart-menu-delete"),
  };

  let editorApi = null;
  let chartApi = null;
  let chartInterval = "1d";
  let chartLoading = false;
  let usingFallback = false;
  let data = null;
  let revision = "";
  let lastSaved = "";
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
    return `/note?symbol=${encodeURIComponent(symbol)}&date=${encodeURIComponent(
      targetDate
    )}&market=${encodeURIComponent(market)}${namePart}`;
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
    if (!forceOverwrite && content === lastSaved) {
      dirty = false;
      if (reason === "manual") setStatus("saved", "已是最新");
      return true;
    }
    if (
      !forceOverwrite &&
      data &&
      !data.exists &&
      !content.trim() &&
      !lastSaved.trim()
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
      data = Object.assign({}, data, {
        exists: !!res.exists,
        content: res.content || "",
        title: res.title || "",
        notes: res.notes || [],
        updated_at: res.updated_at,
        file_size: res.file_size || 0,
        name: (data && data.name) || res.name || "",
      });
      dirty = getContent() !== lastSaved;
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
    if (dirty) {
      const ok = await saveNow("navigate");
      if (!ok || dirty || saving || conflict) return false;
    }
    return !dirty && !saving && !conflict;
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
    if (dirty || saving) {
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
    if (dirty || saving || conflict) {
      showToast("目前內容尚未儲存，已取消切換");
      return false;
    }

    date = targetDate;
    saveUrl = targetUrl;
    data = fresh;
    revision = fresh.revision || "";
    lastSaved = fresh.content || "";
    dirty = false;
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
    if (dirty || saving) {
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
            getContent() !== (fresh.content || "");
          data = Object.assign({}, data, fresh);
          if (!keptTyping) {
            revision = fresh.revision || "";
            lastSaved = fresh.content || "";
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
            title: "",
            notes,
            updated_at: res.updated_at,
            file_size: res.file_size || 0,
          });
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

  function insertIntoFallback(text) {
    const pos = el.fallback.selectionEnd ?? el.fallback.value.length;
    el.fallback.value =
      el.fallback.value.slice(0, pos) + text + el.fallback.value.slice(pos);
    const caret = pos + text.length;
    el.fallback.selectionStart = caret;
    el.fallback.selectionEnd = caret;
    el.fallback.dispatchEvent(new Event("input", { bubbles: true }));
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

  async function insertImageBlob(blob, label = "貼圖") {
    if (!blob) return;
    setStatus("saving", "圖片壓縮中…");
    try {
      const dataUrl = await compressImageBlob(blob);
      const alt = String(label || "貼圖").replace(/[\[\]\n]/g, " ").trim() || "貼圖";
      const md = `![${alt}](${dataUrl})`;
      if (usingFallback) insertIntoFallback(`\n\n${md}\n\n`);
      else if (editorApi) editorApi.insert(md);
      showToast("圖片已壓縮並嵌入筆記");
    } catch (err) {
      showToast(`圖片處理失敗：${err.message}`);
    } finally {
      if (!saving && !dirty) setStatus("saved", "已載入");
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
        legendEl: el.chartLegend,
        readoutEl: el.chartReadout,
        statusEl: el.chartStatus,
        starsEl: el.chartStars,
        onNoteStarSelect: (targetDate) => switchNoteDate(targetDate),
        onNoteContextMenu: (clientX, clientY, target) =>
          openNoteChartMenu(clientX, clientY, target),
      });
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
  }

  function setupToolbar() {
    el.toolbarButtons.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-cmd]");
      if (!btn || !editorApi) return;
      const cmd = btn.dataset.cmd;
      if (cmd === "bold") editorApi.wrap("**", "**", "粗體");
      else if (cmd === "italic") editorApi.wrap("*", "*", "斜體");
      else if (cmd === "strike") editorApi.wrap("~~", "~~", "刪除線");
      else if (cmd === "code") editorApi.wrap("`", "`", "程式碼");
      else if (cmd === "link") editorApi.link();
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
      if (dirty || saving) {
        const ok = await saveNow("navigate");
        if (!ok && (dirty || saving || conflict)) {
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
      if (dirty || saving) {
        event.preventDefault();
        event.returnValue = "";
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && dirty && !saving && !conflict) {
        saveNow("hide");
      }
    });

    window.addEventListener("online", () => {
      if (dirty && !conflict && !saving) saveNow("online");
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
    setupNoteChartMenu();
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
