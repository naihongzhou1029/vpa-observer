# 開發日誌

# 2026/12/10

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
