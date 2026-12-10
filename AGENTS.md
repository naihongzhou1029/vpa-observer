# VPA-Observer Project Instructions

## Redeploy Workflow (重新部署)

When the user asks to "重新部署" (redeploy / deploy) in this repository:
1. Restart the backend service via `./devops.sh redeploy` (or `./devops.sh restart` followed by `open http://127.0.0.1:8050`).
2. Ensure the backend process has restarted cleanly, the system app shortcut (`VPA-Observer.app` on macOS) is up to date, and the frontend URL (`http://127.0.0.1:8050`) is opened in a new tab of the system default browser.

## 部署目標慣例

- 使用者正在驗證手機端（iOS / 行動版面）時，預設部署目標為 NAS：一律執行 `./deploy-nas.sh` 並以 `https://ds723-2nd-brain.tail047852.ts.net:8051` 驗收，不用本機 `127.0.0.1`。
- 本機 `./devops.sh restart` 只做語法檢查與快速冒煙測試；手機端效果確認一律以上 NAS 版本為準。
