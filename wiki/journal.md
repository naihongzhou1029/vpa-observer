# 開發日誌

# 2026/12/10

## 釋出慣例：不再自動開啟本機頁面

- 起因：`v1.3.0` 釋出時依原慣例同步部署本機並自動開啟 `http://127.0.0.1:8050`；使用者表示專案已以 NAS 為主，釋出時不需要自動開本機頁面，除非當次特別要求。
- 決議：釋出仍以 NAS 為準；本機要同步時改用 `./devops.sh redeploy --no-open`，保留服務重啟與 `/Applications/VPA-Observer.app` 捷徑更新，但不開瀏覽器。只有使用者明確說要看本機頁面時，才用 `./devops.sh redeploy`。
- `devops.sh` 新增 `--no-open` 參數，可和 `--no-shortcut` 並用；桌面捷徑本身的啟動腳本仍維持 `redeploy --no-shortcut`，點擊捷徑時照常開頁面。
- 已寫入專案 `AGENTS.md` 的「本機部署：兩種時機」。

## 投資筆記大改版：CodeMirror 行內預覽與右側線圖

- 起點：原本筆記頁用 Toast UI 提供 WYSIWYG／Markdown 雙模式，Markdown 模式是純文字加右側預覽，字級 15px。這次提出三件事：Markdown 編輯字體放大 50%、右側改放可操作的線圖並用 ⬅ 把目前視圖貼進筆記、Markdown 輸入 `- xxx` 要即時變成 `● xxx`。
- 第一版（`20261211a`）：把 Toast UI 換成 CodeMirror 6 行內即時預覽（`frontend/note-editor.js`），支援項目符號、標題、粗體／斜體／刪除線、行內程式碼、引用、分隔線、待辦清單、圖片與 `<br>` 隱藏；游標移到語法上會還原原始 Markdown，字級 22px。右側新增可平移縮放的線圖（`frontend/note-chart.js`），沿用 `/api/bars` 與 VAP、POC、VA70；桌機在中間分隔線放 ⬅ 按鈕，手機用全螢幕覆蓋層。原本 WYSIWYG 分頁由「預覽／原文」取代，工具列也不再提供表格插入，表格在預覽模式維持原始 Markdown。
- 第二版（`20261211b`）：實測覺得線圖太小，比例由線圖 44%／筆記 56% 反轉為線圖 60%／筆記 40%，並移除線圖區 `max-width: 780px` 的上限。
- 第三版（`20261211c`）：使用者認為貼過去的線圖不夠清楚，右側線圖能當場對照就夠了，因此拿掉 ⬅ 貼圖功能；桌機分隔線按鈕與手機底部按鈕一併移除，`note-chart.js` 的截圖程式也刪掉。同時把編輯器字級從 22px 縮到 20px、原文模式從 21px 縮到 19px。剪貼簿貼圖與工具列插圖仍保留。
- 第四版（`20261211d`）：修掉中文輸入法在行尾輸入時游標退回前一個字的 bug。原因是行內預覽的取代範圍由 ViewPlugin 提供，組字期間外掛跳過重建，CM6 把舊範圍重新映射後可能跨到換行，還原游標時就偏了一格。改以 StateField 隨交易原子更新裝飾，另加焦點 StateField，讓未聚焦時仍隱藏尾端 `<br>` 與 `**`。
- 驗證：用 CDP 模擬注音組字，重現「刪除清單下一列、回到上一列行尾輸入」流程；修正後字正確接在行尾，游標停在該字後方。待辦勾選、圖片貼上、原文模式與 60/40 版面都回歸測試過。
- 結果：筆記頁不再依賴 Toast UI，Markdown 是唯一格式；右側線圖純粹作為邊寫邊看的參考，不再把線圖貼進筆記。四個版本都直接部署 NAS，最後靜態檔版號 `20261211d`，驗收網址 `https://ds723-2nd-brain.tail047852.ts.net:8051`。後端未動，`backend/notes.py` 的 Markdown 檔案格式與 `data/notes` 完全不變。

## 釋出 v1.0.2：代號輸入快速鍵、桌機圖例修正

- tag `v1.0.2` 打在 `be75d64`，已推上 origin；patch 內容是 `89f0527` 那次介面修正。
- 依正式釋出慣例，NAS 與本機兩邊都部署：`./deploy-nas.sh` 與 `./devops.sh redeploy`，兩處 `/api/version` 都回 `1.0.2`。
- 本機捷徑 `/Applications/VPA-Observer.app` 已更新為 `VPA-Observer v1.0.2`，背景行程從 PID 17407 換成 23043。
- 本次沒有再動前端，靜態檔維持 `?v=20261210b`。

## VPA-Observer「本地」的實際位置

- 本地＝這台 Mac 上的 repo，不是 NAS 容器。
- 程式碼 `/Users/zhounaihong/Documents/vpa-observer`；執行環境 `.venv/bin/python`（Python 3.12.13，Homebrew）。
- 服務 `127.0.0.1:8050`，由 `uvicorn backend.main:app` 提供；pid 與日誌放 `.run/`；資料庫 `data/vpa_observer.db`（約 50 MB）。
- 桌面捷徑 `/Applications/VPA-Observer.app`，內容是呼叫 `devops.sh redeploy --no-shortcut`。
- 2026/12/10 實測：行程 PID 17407、09:05:58 啟動，`/api/version` 仍回 `1.0.1-dirty`（在 commit `89f0527` 之前起）；但前端靜態檔是即時讀磁碟，`?v=20261210b` 與快速鍵在本機都已生效。
- 版本字要跟上 commit，重跑一次 `./devops.sh redeploy` 即可。

## VPA-Observer 部署慣例改為預設 NAS、改完即刻部署

- 起因：今天改完代號輸入快速鍵後是等使用者自己去驗證，但使用者要的是改完就上 NAS，當場看結果。
- 決議：`vpa-observer` 的部署目標預設一律為 NAS，改完原始碼直接跑 `./deploy-nas.sh`，驗收網址 `https://ds723-2nd-brain.tail047852.ts.net:8051`，不必先問。
- 本機部署降級為例外：只有使用者當次明說「也部署到本地」才跑 `./devops.sh redeploy`；平時 `./devops.sh restart` 只當語法檢查與冒煙測試。
- 同日追加：正式釋出（建 git tag 或發 GitHub Release）時，除了 NAS 也同步部署本地並更新 `VPA-Observer.app` 捷徑；日常改動仍只上 NAS。
- 已寫入專案 `AGENTS.md`，原本「重新部署等於本機 `./devops.sh redeploy`」的流程作廢，那個詞現在直接指向 NAS。
- 前端有改動時，順手把 `frontend/index.html` 的 `?v=` 版本參數往後跳，避免瀏覽器沿用舊快取。
- 同日附帶：輸入提示把 S&P 500 改標在 `SPY` 並移除重複的 `^GSPC`；新增 `/` 與 `Ctrl/Cmd+E` 聚焦輸入框、`Shift+Enter` 觸發「+ 自選」；commit `89f0527` 已推送。

## 找不到 K 線、只剩成交量：拖到價格軸鎖住自動縮放

- 症狀：VRTX、KHC 打開後只畫得出成交量柱，K 線與右側 VAP 分價量條全不見，右側價格軸顯示 65 至 175 這種跟股價毫無關係的區間。
- 原因：在右側價格軸上拖曳（或在軸上滾動滑鼠）會把價格軸從自動縮放切成手動範圍，之後換代號只換資料、不重算刻度；K 線因此落在畫面外，成交量走獨立的覆蓋刻度所以照樣正常，VAP 因為 `priceToCoordinate()` 回傳 `null` 也一起消失。
- 解法：在右側價格軸上雙擊即回到自動縮放，K 線與 VAP 立刻恢復（`lightweight-charts` 4.2.3 的 `axisDoubleClickReset` 預設開啟）。
- 排除程式因素：無頭 Chrome 跑線上同一份程式碼、切換到 KHC，價格軸 19 至 29，K 線、VAP 分價量條、POC 線都正常。
- 決定不加防護程式：知道雙擊價格軸這個操作就夠，不在載入代號時強制 `autoScale`。
