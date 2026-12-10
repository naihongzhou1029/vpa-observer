#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENV_DIR="${ROOT_DIR}/.venv"
RUN_DIR="${ROOT_DIR}/.run"
PID_FILE="${RUN_DIR}/vpa-observer.pid"
LOG_FILE="${RUN_DIR}/vpa-observer.log"
HOST="${VPA_HOST:-127.0.0.1}"
PORT="${VPA_PORT:-8050}"
APP_VERSION="${VPA_VERSION:-}"
if [[ -z "${APP_VERSION}" ]] && git -C "${ROOT_DIR}" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  APP_VERSION="$(git -C "${ROOT_DIR}" describe --tags --always --dirty 2>/dev/null || true)"
fi
if [[ "${APP_VERSION}" == v[0-9]* ]]; then
  APP_VERSION="${APP_VERSION#v}"
fi
[[ -n "${APP_VERSION}" ]] || APP_VERSION="0.0.0"
export VPA_VERSION="${APP_VERSION}"

usage() {
  cat <<EOF
VPA-Observer DevOps 控制中心

用法:
  ./devops.sh setup               建立 Python 虛擬環境、安裝依賴套件並初始化 SQLite
  ./devops.sh start [--daemon]    啟動後端服務 (預設前景；加上 --daemon 背景常駐)
  ./devops.sh stop                停止背景服務
  ./devops.sh restart             重啟背景服務
  ./devops.sh redeploy [--no-shortcut] [--no-open]
                                  重新部署：重啟背景後端服務、更新系統應用程式捷徑；預設開啟前端頁面，--no-open 可只部署不開瀏覽器
  ./devops.sh status              查看服務運行狀態與資料庫摘要
  ./devops.sh logs                追蹤背景服務日誌
  ./devops.sh sync [SYMBOL]       同步全部觀察清單或指定標的的所有週期資料
EOF
}

ensure_venv() {
  if [[ ! -x "${VENV_DIR}/bin/python" ]]; then
    echo "找不到虛擬環境，請先執行: ./devops.sh setup"
    exit 1
  fi
}

cmd_setup() {
  cd "${ROOT_DIR}"
  mkdir -p "${ROOT_DIR}/data" "${RUN_DIR}"

  if command -v uv >/dev/null 2>&1; then
    echo "[1/3] 使用 uv 建立虛擬環境..."
    # Prefer Python 3.12 if system Python is 3.15+ to ensure prebuilt wheels for pandas/numpy
    local py_ver
    py_ver="$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")' 2>/dev/null || echo "3.12")"
    if [[ "${py_ver}" == "3.15" || "${py_ver}" == "3.14" ]]; then
      uv venv --python 3.12 "${VENV_DIR}" --allow-existing
    else
      uv venv "${VENV_DIR}" --allow-existing
    fi
    echo "[2/3] 安裝 Python 依賴套件..."
    uv pip install --python "${VENV_DIR}/bin/python" -r "${ROOT_DIR}/requirements.txt"
  else
    echo "[1/3] 使用 python3 -m venv 建立虛擬環境..."
    python3 -m venv "${VENV_DIR}"
    echo "[2/3] 安裝 Python 依賴套件..."
    "${VENV_DIR}/bin/pip" install --upgrade pip
    "${VENV_DIR}/bin/pip" install -r "${ROOT_DIR}/requirements.txt"
  fi

  echo "[3/3] 初始化 SQLite 資料庫與預設觀察清單..."
  "${VENV_DIR}/bin/python" -c "from backend import db; db.init_db(); print('DB ready:', db.DB_PATH)"
  echo "環境建置完成。"
}

is_running() {
  if [[ -f "${PID_FILE}" ]]; then
    local pid
    pid="$(cat "${PID_FILE}")"
    if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

cmd_start() {
  ensure_venv
  mkdir -p "${RUN_DIR}"
  local daemon_mode="false"
  if [[ "${1:-}" == "--daemon" ]]; then
    daemon_mode="true"
  fi

  if is_running; then
    echo "VPA-Observer 已在運行中 (PID: $(cat "${PID_FILE}"), URL: http://${HOST}:${PORT})"
    return 0
  fi

  cd "${ROOT_DIR}"
  if [[ "${daemon_mode}" == "true" ]]; then
    nohup "${VENV_DIR}/bin/uvicorn" backend.main:app --host "${HOST}" --port "${PORT}" > "${LOG_FILE}" 2>&1 &
    local pid=$!
    echo "${pid}" > "${PID_FILE}"
    sleep 2
    if kill -0 "${pid}" 2>/dev/null; then
      echo "VPA-Observer 已於背景啟動 (PID: ${pid}) -> http://${HOST}:${PORT}"
    else
      echo "啟動失敗，請查看日誌: ${LOG_FILE}"
      tail -n 30 "${LOG_FILE}" || true
      exit 1
    fi
  else
    echo "VPA-Observer 啟動中 -> http://${HOST}:${PORT}"
    exec "${VENV_DIR}/bin/uvicorn" backend.main:app --host "${HOST}" --port "${PORT}"
  fi
}

cmd_stop() {
  if ! is_running; then
    rm -f "${PID_FILE}"
    echo "VPA-Observer 目前未運行。"
    return 0
  fi

  local pid
  pid="$(cat "${PID_FILE}")"
  echo "停止 VPA-Observer (PID: ${pid})..."
  kill "${pid}" 2>/dev/null || true
  for _ in {1..20}; do
    if ! kill -0 "${pid}" 2>/dev/null; then
      break
    fi
    sleep 0.25
  done
  if kill -0 "${pid}" 2>/dev/null; then
    kill -9 "${pid}" 2>/dev/null || true
  fi
  rm -f "${PID_FILE}"
  echo "已停止。"
}

cmd_restart() {
  cmd_stop
  cmd_start --daemon
}

open_browser() {
  local url="http://${HOST}:${PORT}"
  if command -v open >/dev/null 2>&1; then
    open "${url}"
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "${url}" >/dev/null 2>&1 &
  fi
  echo "已於預設瀏覽器開啟 -> ${url}"
}

install_app_shortcut() {
  local os_name
  os_name="$(uname -s)"
  if [[ "${os_name}" == "Darwin" ]]; then
    local apps_dir="/Applications"
    if [[ ! -w "${apps_dir}" ]]; then
      apps_dir="${HOME}/Applications"
      mkdir -p "${apps_dir}"
    fi
    local app_dir="${apps_dir}/VPA-Observer.app"
    local macos_dir="${app_dir}/Contents/MacOS"
    local res_dir="${app_dir}/Contents/Resources"
    mkdir -p "${macos_dir}" "${res_dir}"

    cat > "${macos_dir}/VPA-Observer" <<EOF
#!/usr/bin/env bash
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:\${PATH:-}"
exec "${ROOT_DIR}/devops.sh" redeploy --no-shortcut >> "${RUN_DIR}/vpa-observer.log" 2>&1
EOF
    chmod +x "${macos_dir}/VPA-Observer"

    cat > "${app_dir}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>VPA-Observer</string>
  <key>CFBundleDisplayName</key>
  <string>VPA-Observer v${APP_VERSION}</string>
  <key>CFBundleIdentifier</key>
  <string>local.vpa-observer.launcher</string>
  <key>CFBundleVersion</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>VPA-Observer</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
PLIST

    local icon_src="${ROOT_DIR}/frontend/icon.png"
    if [[ -f "${icon_src}" ]] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
      local tmp_dir iconset_dir
      tmp_dir="$(mktemp -d)"
      iconset_dir="${tmp_dir}/AppIcon.iconset"
      mkdir -p "${iconset_dir}"
      sips -z 16 16     "${icon_src}" --out "${iconset_dir}/icon_16x16.png"      >/dev/null
      sips -z 32 32     "${icon_src}" --out "${iconset_dir}/icon_16x16@2x.png"   >/dev/null
      sips -z 32 32     "${icon_src}" --out "${iconset_dir}/icon_32x32.png"      >/dev/null
      sips -z 64 64     "${icon_src}" --out "${iconset_dir}/icon_32x32@2x.png"   >/dev/null
      sips -z 128 128   "${icon_src}" --out "${iconset_dir}/icon_128x128.png"    >/dev/null
      sips -z 256 256   "${icon_src}" --out "${iconset_dir}/icon_128x128@2x.png" >/dev/null
      sips -z 256 256   "${icon_src}" --out "${iconset_dir}/icon_256x256.png"    >/dev/null
      sips -z 512 512   "${icon_src}" --out "${iconset_dir}/icon_256x256@2x.png" >/dev/null
      sips -z 512 512   "${icon_src}" --out "${iconset_dir}/icon_512x512.png"    >/dev/null
      sips -z 1024 1024 "${icon_src}" --out "${iconset_dir}/icon_512x512@2x.png" >/dev/null
      iconutil -c icns "${iconset_dir}" -o "${res_dir}/AppIcon.icns"
      rm -rf "${tmp_dir}"
    fi

    touch "${app_dir}"
    local lsregister="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
    if [[ -x "${lsregister}" ]]; then
      "${lsregister}" -f "${app_dir}" >/dev/null 2>&1 || true
    fi
    echo "已更新系統應用程式捷徑 -> ${app_dir}"
  elif [[ "${os_name}" == "Linux" ]]; then
    local desktop_dir="${HOME}/.local/share/applications"
    local desktop_file="${desktop_dir}/vpa-observer.desktop"
    mkdir -p "${desktop_dir}"
    cat > "${desktop_file}" <<EOF
[Desktop Entry]
Type=Application
Name=VPA-Observer v${APP_VERSION}
Comment=台美股量價看盤
Exec="${ROOT_DIR}/devops.sh" redeploy --no-shortcut
Icon=${ROOT_DIR}/frontend/icon.png
Terminal=false
Categories=Finance;Utility;
Version=${APP_VERSION}
EOF
    chmod +x "${desktop_file}"
    echo "已更新系統應用程式捷徑 -> ${desktop_file}"
  fi
}

cmd_redeploy() {
  local install_shortcut="true"
  local should_open="true"
  local arg
  for arg in "$@"; do
    case "${arg}" in
      --no-shortcut) install_shortcut="false" ;;
      --no-open) should_open="false" ;;
      *)
        echo "未知參數: ${arg}" >&2
        exit 1
        ;;
    esac
  done
  if [[ "${install_shortcut}" == "true" ]]; then
    install_app_shortcut
  fi
  cmd_restart
  if [[ "${should_open}" == "true" ]]; then
    open_browser
  else
    echo "未開啟瀏覽器（--no-open）-> http://${HOST}:${PORT}"
  fi
}

cmd_status() {
  if is_running; then
    echo "狀態: 運行中 (PID: $(cat "${PID_FILE}"), URL: http://${HOST}:${PORT})"
    if command -v curl >/dev/null 2>&1; then
      curl -fsS "http://${HOST}:${PORT}/api/status" 2>/dev/null || true
      echo ""
    fi
  else
    echo "狀態: 未運行"
    if [[ -x "${VENV_DIR}/bin/python" ]]; then
      cd "${ROOT_DIR}"
      "${VENV_DIR}/bin/python" -c "from backend import db; db.init_db(); print('DB:', db.get_db_stats())"
    fi
  fi
}

cmd_logs() {
  if [[ ! -f "${LOG_FILE}" ]]; then
    echo "尚無日誌檔案: ${LOG_FILE}"
    exit 0
  fi
  tail -f -n 80 "${LOG_FILE}"
}

cmd_sync() {
  ensure_venv
  cd "${ROOT_DIR}"
  local target="${1:-}"
  "${VENV_DIR}/bin/python" - "${target}" <<'PY'
import json
import sys
from backend import db, fetcher, scheduler

db.init_db()
raw_target = sys.argv[1].strip() if len(sys.argv) > 1 else ""
if raw_target:
    canonical, market = fetcher.normalize_symbol(raw_target)
    if not db.get_watchlist_item(canonical):
        db.upsert_watchlist_item(canonical, market)
    res = scheduler.sync_symbols(symbols=[canonical], full=False)
else:
    res = scheduler.sync_symbols(full=False)

print(json.dumps(res, ensure_ascii=False, indent=2))
PY
}

main() {
  local cmd="${1:-}"
  shift || true
  case "${cmd}" in
    setup)   cmd_setup "$@" ;;
    start)   cmd_start "$@" ;;
    stop)    cmd_stop "$@" ;;
    restart)         cmd_restart "$@" ;;
    redeploy|deploy) cmd_redeploy "$@" ;;
    status)          cmd_status "$@" ;;
    logs)    cmd_logs "$@" ;;
    sync)    cmd_sync "$@" ;;
    *)       usage; exit 1 ;;
  esac
}

main "$@"
