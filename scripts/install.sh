#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_DIR="$(cd "${APP_DIR}/.." && pwd)"
SERVICE_NAME="playerokharness"

echo "==> Установка PlayerOK Harness (pkh) из ${APP_DIR}"

# --- Node.js ---------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  echo "Ошибка: требуется Node.js >= 22.13 (https://nodejs.org)" >&2
  exit 1
fi

NODE_RAW="$(node -v 2>/dev/null || true)"
NODE_VERSION="${NODE_RAW#v}"
NODE_MAJOR="${NODE_VERSION%%.*}"
NODE_REST="${NODE_VERSION#*.}"
NODE_MINOR="${NODE_REST%%.*}"
case "${NODE_MAJOR}" in ''|*[!0-9]*) NODE_MAJOR=0 ;; esac
case "${NODE_MINOR}" in ''|*[!0-9]*) NODE_MINOR=0 ;; esac
if [ "${NODE_MAJOR}" -lt 22 ] || { [ "${NODE_MAJOR}" -eq 22 ] && [ "${NODE_MINOR}" -lt 13 ]; }; then
  echo "Ошибка: требуется Node.js >= 22.13, установлен ${NODE_RAW:-«неизвестно»} (https://nodejs.org)" >&2
  echo "        В Node 22.5–22.12 встроенный node:sqlite спрятан за флагом --experimental-sqlite," >&2
  echo "        а @pkh/core импортирует его статически: на этих версиях бот не стартует." >&2
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "==> Устанавливаю pnpm через corepack..."
  corepack enable || npm install -g pnpm
fi

cd "${APP_DIR}"
pnpm install
pnpm build

# --- Python-sidecar (обход антибота DDoS-Guard) ----------------------------
# Обход не обязателен для запуска: без curl_cffi бот работает с прямым HTTP и
# честно возвращает BotCheckDetectedError. Поэтому сбой установки python-части —
# предупреждение, а не ошибка установки.
SIDECAR_DIR="${APP_DIR}/tools/pokshield"
SIDECAR_REQUIREMENTS="${SIDECAR_DIR}/requirements.txt"
# Тот же путь, что ищет PokshieldProcessManager: PKH_PYTHON -> <repo>/venv -> <repo>/.venv -> python3.
VENV_DIR="${REPO_DIR}/venv"

python_at_least_310() {
  local py="$1" raw major minor
  [ -x "${py}" ] || return 1
  raw="$("${py}" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null)" || return 1
  major="${raw%%.*}"
  minor="${raw#*.}"
  case "${major}" in ''|*[!0-9]*) return 1 ;; esac
  case "${minor}" in ''|*[!0-9]*) return 1 ;; esac
  [ "${major}" -gt 3 ] || { [ "${major}" -eq 3 ] && [ "${minor}" -ge 10 ]; }
}

install_sidecar() {
  local candidate python_bin=""
  if [ ! -f "${SIDECAR_REQUIREMENTS}" ]; then
    echo "    файл ${SIDECAR_REQUIREMENTS} не найден" >&2
    return 1
  fi
  for candidate in python3.12 python3.11 python3.10 python3; do
    if command -v "${candidate}" >/dev/null 2>&1 && python_at_least_310 "$(command -v "${candidate}")"; then
      python_bin="$(command -v "${candidate}")"
      break
    fi
  done
  if [ -z "${python_bin}" ]; then
    echo "    не найден python >= 3.10 (ищем python3.12/python3.11/python3.10/python3)" >&2
    return 1
  fi
  if [ ! -x "${VENV_DIR}/bin/python" ]; then
    echo "==> Создаю python-окружение sidecar: ${VENV_DIR}"
    "${python_bin}" -m venv "${VENV_DIR}" || {
      echo "    python -m venv не сработал (в Debian/Ubuntu нужен пакет python3-venv)" >&2
      return 1
    }
  fi
  echo "==> Ставлю curl_cffi в ${VENV_DIR}"
  "${VENV_DIR}/bin/python" -m pip install --quiet --upgrade pip || true
  "${VENV_DIR}/bin/python" -m pip install --quiet -r "${SIDECAR_REQUIREMENTS}" || return 1
  # --check печатает JSON и выходит 1, если curl_cffi или профили недоступны.
  ( cd "${SIDECAR_DIR}" && "${VENV_DIR}/bin/python" -m pokshield --check )
}

if install_sidecar; then
  echo "✅ Антибот-обход готов: python-sidecar pokshield в ${VENV_DIR}"
else
  echo "⚠️  Антибот-обход недоступен: python-sidecar pokshield не установлен."
  echo "    Бот запустится и будет ходить напрямую; DDoS-Guard PlayerOK может ответить 403."
  echo "    Ручная установка (любой из вариантов):"
  echo "      python3 -m venv ${VENV_DIR}"
  echo "      ${VENV_DIR}/bin/python -m pip install -r ${SIDECAR_REQUIREMENTS}"
  echo "      либо PKH_ANTIBOT_PYTHON=/path/to/python с уже установленным curl_cffi"
fi

if command -v systemctl >/dev/null 2>&1 && [[ "$(id -u)" -eq 0 ]]; then
  cat >/etc/systemd/system/${SERVICE_NAME}.service <<EOF
[Unit]
Description=PlayerOK Harness (pkh) — Cordis 4 + TypeScript
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
ExecStart="$(command -v node)" "${APP_DIR}/packages/app/dist/cli.js" start --data-dir "${APP_DIR}"
Restart=always
RestartSec=5
Environment=NODE_ENV=production
# Environment=PKH_PROFILE=prod
# Sidecar нашёлся автоматически (<repo>/venv); явный путь нужен, только если python стоит отдельно:
# Environment=PKH_ANTIBOT_PYTHON=/usr/local/bin/python3

[Install]
WantedBy=multi-user.target
EOF

  cat >/usr/local/bin/pkh <<EOF
#!/usr/bin/env bash
CMD="\${1:-status}"
shift || true
case "\${CMD}" in
  setup)    exec node "${APP_DIR}/packages/app/dist/cli.js" setup --data-dir "${APP_DIR}" "\$@" ;;
  doctor)   exec node "${APP_DIR}/packages/app/dist/cli.js" doctor --data-dir "${APP_DIR}" "\$@" ;;
  config)   exec node "${APP_DIR}/packages/app/dist/cli.js" config "\$@" --data-dir "${APP_DIR}" ;;
  plugins)  exec node "${APP_DIR}/packages/app/dist/cli.js" plugins "\$@" --data-dir "${APP_DIR}" ;;
  backup)   exec node "${APP_DIR}/packages/app/dist/cli.js" backup "\$@" --data-dir "${APP_DIR}" ;;
  start)    systemctl start ${SERVICE_NAME} ;;
  stop)     systemctl stop ${SERVICE_NAME} ;;
  restart)  systemctl restart ${SERVICE_NAME} ;;
  status)   systemctl status ${SERVICE_NAME} ;;
  enable)   systemctl enable ${SERVICE_NAME} ;;
  disable)  systemctl disable ${SERVICE_NAME} ;;
  log)      journalctl -u ${SERVICE_NAME} -f ;;
  log100)   journalctl -u ${SERVICE_NAME} -n 100 --no-pager ;;
  *)        echo "Использование: pkh {setup|doctor|config|plugins|backup|start|stop|restart|status|enable|disable|log|log100}" ;;
esac
EOF
  chmod +x /usr/local/bin/pkh
  systemctl daemon-reload
  echo "✅ Установлен systemd-сервис ${SERVICE_NAME} и команда pkh"
  echo "   Запустите первичную настройку: pkh setup"
else
  echo "✅ Сборка завершена. Запустите настройку:"
  echo "   node ${APP_DIR}/packages/app/dist/cli.js setup"
  echo "   node ${APP_DIR}/packages/app/dist/cli.js start"
fi
