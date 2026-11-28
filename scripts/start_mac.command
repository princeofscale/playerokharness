#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_DIR="$(cd "${APP_DIR}/.." && pwd)"
cd "${APP_DIR}"

if [ ! -d "node_modules" ]; then
  echo "Устанавливаю зависимости..."
  pnpm install
fi

# Incremental build on every start: a stale dist/ used to run silently after a
# source change. Set PKH_SKIP_BUILD=1 to skip it.
if [ "${PKH_SKIP_BUILD:-0}" != "1" ]; then
  echo "Собираю PlayerOK Harness (pkh)..."
  pnpm build
fi

# Антибот-обход DDoS-Guard идёт через python-sidecar pokshield (curl_cffi).
# Без него бот работает, но PlayerOK может ответить 403, поэтому предупреждаем
# честно и один раз, а не падаем.
sidecar_python_ready() {
  local py
  for py in "${REPO_DIR}/venv/bin/python" "${REPO_DIR}/.venv/bin/python"; do
    [ -x "${py}" ] || continue
    if "${py}" -c 'import curl_cffi' >/dev/null 2>&1; then
      return 0
    fi
  done
  if command -v python3 >/dev/null 2>&1 && python3 -c 'import curl_cffi' >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

if ! sidecar_python_ready; then
  echo "ℹ️  Python-sidecar pokshield недоступен: нет python с пакетом curl_cffi."
  echo "    Обход антибота DDoS-Guard работать не будет — запросы пойдут напрямую."
  echo "    Установка: bash scripts/install.sh (создаст ${REPO_DIR}/venv и поставит curl_cffi)"
fi

if [ ! -f "settings.yaml" ] && [ ! -f "bot_settings/config.json" ]; then
  node packages/app/dist/cli.js setup --data-dir "${APP_DIR}"
fi

exec node packages/app/dist/cli.js start --data-dir "${APP_DIR}"
