#!/usr/bin/env bash
set -euo pipefail

# VPA-Observer -> DS723+ 一鍵部署
# 用法：
#   ./deploy-nas.sh            # 打包上傳 + 重建容器
#   ./deploy-nas.sh --init     # 首次部署：含建目錄、tailscale serve

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAS_HOST="${NAS_HOST:-ds723-nas}"
NAS_DIR="${NAS_DIR:-/volume1/docker/vpa-observer}"
LOCAL_PORT="${VPA_PORT:-8050}"
TS_PORT="${TS_PORT:-8051}"
DO_INIT="false"

for arg in "$@"; do
  case "$arg" in
    --init) DO_INIT="true" ;;
    -h|--help)
      sed -n '2,8p' "$0"
      exit 0
      ;;
    *)
      echo "未知參數: $arg" >&2
      exit 1
      ;;
  esac
done

echo "==> 目標：${NAS_HOST}:${NAS_DIR} (local ${LOCAL_PORT} -> tailscale https ${TS_PORT})"

if [[ "${DO_INIT}" == "true" ]]; then
  echo "==> [init] 建立目錄與權限（會提示 sudo 密碼）..."
  ssh -t "${NAS_HOST}" "sudo mkdir -p '${NAS_DIR}/data' && sudo chown -R 1026:101 '${NAS_DIR}' && sudo chmod -R 755 '${NAS_DIR}'"
fi

echo "==> 打包並上傳原始碼（排除 .git/.venv/.run/data DB）..."
tar --exclude='.git' \
    --exclude='.venv' \
    --exclude='.run' \
    --exclude='__pycache__' \
    --exclude='*.pyc' \
    --exclude='data/*.db' \
    --exclude='data/*.db-shm' \
    --exclude='data/*.db-wal' \
    -czf - -C "${ROOT_DIR}" . | ssh "${NAS_HOST}" "cat > '${NAS_DIR}/src.tar.gz'"

echo "==> 遠端解壓、重建並啟動容器..."
ssh -t "${NAS_HOST}" "cd '${NAS_DIR}' && tar -xzf src.tar.gz && rm -f src.tar.gz && sudo /usr/local/bin/docker compose up -d --build"

if [[ "${DO_INIT}" == "true" ]]; then
  echo "==> [init] 設定 Tailscale HTTPS serve (port ${TS_PORT} -> 127.0.0.1:${LOCAL_PORT})..."
  ssh -t "${NAS_HOST}" "sudo /var/packages/Tailscale/target/bin/tailscale serve --bg --https=${TS_PORT} http://127.0.0.1:${LOCAL_PORT}"
fi

echo "==> 驗證容器狀態..."
ssh -t "${NAS_HOST}" "sudo /usr/local/bin/docker ps --filter name=vpa-observer --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'"

echo "==> 完成。網址：https://ds723-2nd-brain.tail047852.ts.net:${TS_PORT}"
