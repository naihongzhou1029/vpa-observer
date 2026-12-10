(() => {
  const SYMBOL_RE = /^[A-Z0-9^][A-Z0-9._^=-]{0,31}$/;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const MAX_IMAGE_DIM = 1600;
  const IMAGE_QUALITY = 0.86;
  const AUTOSAVE_DELAY = 900;
  const LARGE_FILE_BYTES = 8 * 1024 * 1024;

  const params = new URLSearchParams(window.location.search);
  const symbol = (params.get("symbol") || "").trim().toUpperCase();
  const date = (params.get("date") || "").trim();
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
    editorWrap: document.getElementById("note-editor-wrap"),
    toastEditor: document.getElementById("toast-editor"),
    fallback: document.getElementById("note-fallback"),
    hint: document.getElementById("note-hint"),
    stats: document.getElementById("note-stats"),
    toast: document.getElementById("note-toast"),
  };

  let editor = null;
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

  const saveUrl = `/api/notes/${encodeURIComponent(symbol)}/${encodeURIComponent(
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
    return `/note?symbol=${encodeURIComponent(symbol)}&date=${encodeURIComponent(
      targetDate
    )}&market=${encodeURIComponent(market)}`;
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
    el.editorWrap.classList.add("note-editor-disabled");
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
    if (editor) return editor.getMarkdown();
    return "";
  }

  function updateHeader() {
    el.symbol.textContent = symbol;
    const displayName = (data && data.name) || nameParam || "";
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

  function broadcast(action) {
    try {
      if (!notesChannel) notesChannel = new BroadcastChannel("vpa-notes");
      notesChannel.postMessage({
        symbol,
        date,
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

  async function reloadLatestSection() {
    try {
      const fresh = await apiFetch(saveUrl);
      loadingContent = true;
      if (usingFallback) {
        el.fallback.value = fresh.content || "";
      } else if (editor) {
        editor.setMarkdown(fresh.content || "", false);
      }
      window.setTimeout(() => {
        loadingContent = false;
      }, 80);
      lastSaved = fresh.content || "";
      revision = fresh.revision || "";
      data = Object.assign({}, data, fresh);
      dirty = false;
      conflict = false;
      hideConflict();
      updateHeader();
      updateDateSelect(data.notes || []);
      updateStatsNow();
      setStatus("saved", "已載入最新版本");
      showToast("已載入最新版本");
    } catch (err) {
      showToast(`載入失敗：${err.message}`);
    }
  }

  function insertIntoFallback(text) {
    const start = el.fallback.selectionStart ?? el.fallback.value.length;
    const end = el.fallback.selectionEnd ?? start;
    el.fallback.value =
      el.fallback.value.slice(0, start) + text + el.fallback.value.slice(end);
    const caret = start + text.length;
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

  async function handleImageBlob(blob, callback) {
    if (!blob) return;
    setStatus("saving", "圖片壓縮中…");
    let dataUrl = "";
    try {
      dataUrl = await compressImageBlob(blob);
      callback(dataUrl, blob.name || "貼圖");
      showToast("圖片已壓縮並以 Base64 嵌入");
    } catch (err) {
      try {
        dataUrl = await blobToDataUrl(blob);
        callback(dataUrl, blob.name || "貼圖");
        showToast("圖片已以 Base64 嵌入（未壓縮）");
      } catch (readErr) {
        showToast(`圖片處理失敗：${err.message}`);
      }
    } finally {
      if (!saving && !dirty) {
        setStatus("saved", "已載入");
      }
    }
  }

  function initFallback() {
    usingFallback = true;
    el.toastEditor.classList.add("hidden");
    el.fallback.classList.remove("hidden");
    el.fallback.value = lastSaved;
    el.fallback.addEventListener("input", markDirty);

    el.fallback.addEventListener("paste", async (event) => {
      const items = event.clipboardData && event.clipboardData.items;
      if (!items) return;
      for (const item of items) {
        if (!item.type || !item.type.startsWith("image/")) continue;
        event.preventDefault();
        const blob = item.getAsFile();
        if (!blob) continue;
        try {
          const dataUrl = await compressImageBlob(blob);
          insertIntoFallback(`\n![貼圖](${dataUrl})\n`);
          showToast("圖片已壓縮並以 Base64 嵌入");
        } catch (err) {
          showToast(`圖片處理失敗：${err.message}`);
        }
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
      try {
        const dataUrl = await compressImageBlob(image);
        insertIntoFallback(`\n![貼圖](${dataUrl})\n`);
        showToast("圖片已壓縮並以 Base64 嵌入");
      } catch (err) {
        showToast(`圖片處理失敗：${err.message}`);
      }
    });

    showToast("富文本編輯器載入失敗，已切換為 Markdown 純文字模式");
  }

  function initEditor() {
    const toastui = window.toastui;
    if (!toastui || typeof toastui.Editor !== "function") {
      initFallback();
      return;
    }

    const compact = window.innerWidth <= 720;
    const toolbarItems = compact
      ? [
          ["heading", "bold", "italic"],
          ["ul", "ol"],
          ["image"],
        ]
      : [
          ["heading", "bold", "italic", "strike"],
          ["hr", "quote"],
          ["ul", "ol", "task", "indent", "outdent"],
          ["table", "image", "link"],
          ["code", "codeblock"],
        ];

    const availableHeight = Math.max(320, el.editorWrap.clientHeight || 320);
    editor = new toastui.Editor({
      el: el.toastEditor,
      height: `${availableHeight}px`,
      initialEditType: "wysiwyg",
      previewStyle: "vertical",
      initialValue: lastSaved,
      usageStatistics: false,
      theme: "dark",
      autofocus: false,
      hideModeSwitch: false,
      toolbarItems,
      hooks: {
        addImageBlobHook: (blob, callback) => {
          handleImageBlob(blob, callback);
        },
      },
    });

    if (typeof ResizeObserver === "function") {
      const editorResize = new ResizeObserver(() => {
        if (!editor) return;
        const height = Math.max(320, el.editorWrap.clientHeight || 320);
        try {
          editor.setHeight(`${height}px`);
        } catch (_) {}
      });
      editorResize.observe(el.editorWrap);
    }

    editor.on("change", () => {
      if (loadingContent) return;
      markDirty();
    });

    if (!lastSaved.trim() && !window.matchMedia("(pointer: coarse)").matches) {
      window.setTimeout(() => {
        try {
          editor.moveCursorToEnd(true);
        } catch (_) {}
      }, 80);
    }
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
    initEditor();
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
