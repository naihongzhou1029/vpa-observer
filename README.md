# VPA-Observer

台美股量價分析（VPA）與可視範圍分價量表（VAP）看盤系統，基於 Anna Coulling《A Complete Guide To Volume Price Analysis》的量價理論設計，結合 `FastAPI`、`SQLite` 本地快取與 `TradingView Lightweight Charts` 打造輕量即時看盤介面。

![VPA-Observer 看盤介面預覽](frontend/preview.png)

## 核心功能

- 多週期台美股與指數 K 線：支援 `5m`、`15m`、`60m`、`1d`、`1w`、`1mo`（週 K 與月 K 由日 K 依市場時區即時聚合），並支援台股紅漲綠跌與國際綠漲紅跌配色切換。
- 量能 20MA 基準與 VPA 訊號標記：自動計算每根 K 棒相對 20 期均量（`vol_ma20`）的量比，區分超大量（2.0x 以上）、高量（1.3 至 2.0x）、均量（0.7 至 1.3x）與縮量（低於 0.7x），並標記爆量長紅、爆量長黑、高量避雷針、高量下影線、量價背離等異常訊號與白色虛線 20MA 均量折線。幅比改以 True Range（`max(High − Low, |High − 前收|, |Low − 前收|)`）相對 20 期平均 TR 計算，跳空會計入；訊號中的寬幅／窄幅判斷也同步使用這個 TR 幅比。
- 可視範圍分價量表（VAP）：隨畫面縮放與平移即時重算當前可視區間的價格成交量分佈（可調 24 / 40 / 60 格），自動標示控制點（`POC`）與 70% 價值區間（`VA70%`）。
- 觀察清單與多色標籤篩選：依台股（`TW`）與美股（`US`）分區顯示最新收盤價與漲跌幅，支援無色、紅、黃、綠多選標籤過濾，並自動整合證交所／櫃買中心與 Yahoo Finance 的台股中英文雙語名稱。
- 投資筆記與日期星號：以股票為單位將筆記存成 Markdown（`data/notes/<代號>.md`），每個日期是一個第一階標題；有筆記的日期會在蠟燭下方顯示金色星號。桌機 Hover 星號顯示 Markdown 預覽，點擊星號、預覽或在圖上按右鍵即可開啟編輯器；編輯器以 `CodeMirror 6` 實作 Markdown 行內即時預覽（輸入 `- ` 立即變成 `●`），右側另有可平移縮放的即時線圖方便邊寫邊對照。支援剪貼簿貼圖（Base64 內嵌）、自動存檔與版本衝突保護。手機版不顯示 Hover 預覽，點星號直接開全文，線圖改用全螢幕覆蓋層操作（行動版為檢視導向，新增與刪除請在桌機右鍵操作）。
- 代號與公司名稱模糊搜尋：查詢框輸入代號、公司名或其中一個字（例如 `帆`、`宣`、`帆宣`）即時列出部分符合的台股／美股標的，支援鍵盤上下鍵選擇，點擊即可載入 K 線。
- 指數成交量自動補齊：針對 Yahoo Finance 缺漏成交量的指數，提供 `^TWII` 透過證交所盤後交易資訊（`FMTQIK`）補齊成交量，以及 `^SOX` 自動以 `SOXX` 同週期成交量回填。
- 盤中與盤後排程同步：透過 `APScheduler` 依台北（`Asia/Taipei`）與紐約（`America/New_York`）交易時段自動執行盤中與盤後資料更新，無須手動刷新。
- 一鍵部署與桌面捷徑：透過 `./devops.sh redeploy` 即可自動建立環境、重啟背景服務、更新系統應用程式捷徑（macOS `VPA-Observer.app` / Linux `.desktop`）並於預設瀏覽器開啟看盤介面。

## 技術架構

- 後端服務：`FastAPI`、`uvicorn`、`APScheduler`、`httpx`、`pydantic`
- 行情與運算：`yfinance`、`pandas`、`numpy`、`tzdata`
- 資料儲存：`SQLite`（WAL 模式，存放於 `data/vpa_observer.db`）
- 前端圖表：原生 HTML / CSS / JavaScript 搭配 `TradingView Lightweight Charts` 與 Canvas VAP 疊圖

## 快速開始

### 1. 初始化環境與資料庫

```bash
./devops.sh setup
```

### 2. 部署並開啟看盤介面

```bash
./devops.sh redeploy
```

執行後服務預設運行於 `http://127.0.0.1:8050`（可透過環境變數 `VPA_HOST` 與 `VPA_PORT` 調整），並會自動建立系統應用程式捷徑。

### 常用維運指令

- `./devops.sh start [--daemon]`：啟動後端服務（預設前景執行，加上 `--daemon` 於背景常駐）
- `./devops.sh stop`：停止背景服務
- `./devops.sh restart`：重啟背景服務
- `./devops.sh redeploy`：更新系統捷徑、重啟背景服務並於瀏覽器開啟前端頁面
- `./devops.sh status`：查看服務運行狀態、排程資訊與資料庫統計
- `./devops.sh logs`：即時追蹤背景服務日誌（`.run/vpa-observer.log`）
- `./devops.sh sync [SYMBOL]`：手動同步全部觀察清單或指定標的的各週期資料

### 版本號

版本號以 Git tag 維護（例如 `v1.0.0`），不再使用 `VERSION` 檔。後端啟動時依序從環境變數 `VPA_VERSION`（Docker 建置參數）或 `git describe --tags` 解析版本並提供 `GET /api/version`，前端據此更新瀏覽器分頁標題與頂端品牌名稱的版本標籤；`./devops.sh redeploy` 也會把同一版本寫入系統應用程式捷徑（macOS `CFBundleDisplayName` 與 `CFBundleVersion`、Linux `.desktop` 的 `Name` 與 `Version`）。改版只需在目標 commit 建立新 tag（例如 `git tag -a v1.1.0 -m "v1.1.0"`）後重新部署；NAS 部署由 `./deploy-nas.sh` 解析本機 tag 並以 `VPA_VERSION` 建置參數傳入容器。

## 代號查詢格式

系統底層串接 Yahoo Finance 行情資料，查詢框支援以下格式：

| 標的類型 | 輸入範例 | 說明 |
| --- | --- | --- |
| 台股個股 / ETF | `2330`、`6488`、`0050` | 純數字代號會自動探測 `.TW`（上市）與 `.TWO`（上櫃），亦可直接輸入 `2330.TW` |
| 公司名稱 | `帆宣`、`帆`、`宣` | 支援台股公司全名或部分字元模糊搜尋；`帆` 會列出帆宣、君帆、弘帆等符合標的以供點選 |
| 美股個股 / ETF | `NVDA`、`MU`、`SPY`、`SOXX` | 直接輸入美股代號，或輸入 `NVIDIA` 等公司名稱 |
| 市場指數 | `^TWII`、`^SOX`、`^GSPC`、`^IXIC`、`^DJI` | 指數類代號必須加上 `^` 前綴 |

## 投資筆記

右上角的「投資筆記」核取方塊控制蠟燭下方星號與 Hover 預覽的顯示，偏好會存在瀏覽器本機。把筆記關掉時仍可在圖上按右鍵編輯，動作會自動把顯示打開。

- 在桌機蠟燭上按右鍵開啟選單：
  - 編輯投資筆記：該日沒有筆記時視同新增，於新分頁開啟編輯器。
  - 刪除投資筆記：刪除該日期區段；若同週／同月有多篇，選單會操作最新一篇並在標題下方提示。
- 桌機 Hover 星號會顯示 Markdown 預覽；預覽預設出現在星號右下方，碰到視窗右緣會翻到左側，碰到下緣會翻到上方。點擊卡片或星號都會開啟編輯器。
- 手機與觸控裝置不顯示 Hover 預覽，直接點星號開啟全文；週 K／月 K 的聚合星號會開啟最新一篇，編輯器右上角可切換同標的的其他日期。行動版保留原本的按住看價手勢，不提供右鍵選單。
- 筆記檔名以股票為單位，例如 `data/notes/2330.TW.md`、`data/notes/NVDA.md`。檔案內每個日期是一個第一階標題（`# 2026-10-07`），編輯器頁首顯示的日期就是該標題，內文建議從 `##` 開始。
- 編輯器以 Markdown 為唯一格式，提供「預覽」與「原文」兩種模式：預覽模式會把項目符號、標題、粗體、斜體、刪除線、行內程式碼、引用、分隔線、待辦清單與圖片即時渲染成所見即所得；把游標移到語法上（或用方向鍵／Home 進到行首）會暫時還原該段原始 Markdown。停止輸入約 0.9 秒後自動儲存，`Ctrl/Cmd+S` 立即儲存，`Ctrl/Cmd+B` 粗體、`Ctrl/Cmd+I` 斜體、`Ctrl/Cmd+K` 連結。
- 筆記頁右側線圖與主要看盤頁共用 `/api/bars`，佔視窗 60%（筆記 40%），支援 `5m`、`15m`、`60m`、`日K`、`週K`、`月K` 切換、拖曳平移、滾輪或雙指縮放，並同步繪製 VAP 分價量、POC 與 70% 價值區間，方便邊寫筆記邊對照線圖，不需要再把線圖貼進筆記。手機版按工具列的「📈 線圖」開啟全螢幕線圖，關閉後回到編輯器。
- 貼上剪貼簿圖片（或把圖片拖進編輯器）會自動縮圖到最長邊 1600 px、轉成 WebP／JPEG 後以 Base64 內嵌；圖片不會出現在圖表 Hover 預覽中，只顯示張數，避免預覽載入過大的資料。
- 同一篇筆記在兩個分頁同時修改時，後儲存的一方會收到版本衝突提示，可選擇「載入最新版本」或「仍要覆蓋」，不會默默覆蓋。
- `data/notes/` 已排除在 NAS 部署包之外，避免本機測試筆記覆蓋 NAS 上的正式筆記；要搬移筆記時請手動複製該目錄。

## 專案目錄結構

- `backend/main.py`：FastAPI 入口、靜態檔案掛載與 REST API 端點（`/api/search`、`/api/watchlist`、`/api/bars`、`/api/notes`、`/api/sync`、`/api/status`、`/api/version`）；另提供 `/note` 獨立筆記編輯頁。
- `backend/fetcher.py`：代號正規化 `normalize_symbol()`、公司名稱模糊搜尋 `search_symbols()`、Yahoo Finance / FinMind 抓取、指數補量與週／月 K 聚合
- `backend/vpa.py`：20MA 量能分級與單根 VPA 異常訊號引擎 `analyze_vpa()`
- `backend/notes.py`：投資筆記 Markdown 檔案讀寫、日期區段解析、Base64 圖片預覽剝除、原子寫入與版本衝突檢查
- `backend/db.py`：SQLite 資料表初始化與觀察清單／OHLCV 讀寫
- `backend/scheduler.py`：台美股盤中與盤後自動同步排程
- `frontend/`：看盤前端頁面（`index.html`、`app.js`、`style.css`、`icon.png`、`preview.png`）與筆記編輯頁（`note.html`、`note.js`、`note.css`、`note-editor.js`、`note-chart.js`）
- `data/notes/`：以股票為單位的 Markdown 投資筆記（執行時自動建立，部署時不覆蓋 NAS 版本）
- `devops.sh`：環境建置、服務啟停、系統捷徑安裝與資料同步腳本
