# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@12.23.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/playerok/package.json packages/playerok/
COPY packages/plugin-analytics/package.json packages/plugin-analytics/
COPY packages/plugin-automation/package.json packages/plugin-automation/
COPY packages/plugin-retry-queue/package.json packages/plugin-retry-queue/
COPY packages/plugin-telegram/package.json packages/plugin-telegram/
COPY packages/plugin-web/package.json packages/plugin-web/
COPY packages/app/package.json packages/app/

RUN pnpm install --frozen-lockfile

# .dockerignore исключает **/node_modules, **/dist и **/*.tsbuildinfo: в контекст
# попадают только исходники, поэтому образ не может «подхватить» чужую сборку.
COPY packages ./packages
# --yes: prune не должен ждать интерактивного подтверждения в неинтерактивной сборке.
RUN pnpm build && pnpm prune --prod --yes

# Debian (glibc), а не Alpine: для curl_cffi нужны бинарные manylinux-колёса,
# которые ставятся на musl только после сборки из исходников (gcc/rust).
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PKH_DATA_DIR=/data
ENV PKH_LOG_FORMAT=json
# Пакет pokshield (python sidecar на curl_cffi) уже в образе: указываем его python,
# чтобы антибот-обход работал без установки python на хосте. Имя переменной
# соответствует core-маппингу PKH_ANTIBOT_PYTHON -> playerok.api.antibot.python
# (см. packages/core/src/config/yaml-config-manager.ts).
ENV PKH_ANTIBOT_PYTHON=/opt/pokshield/venv/bin/python

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/pokshield/venv

# Зависимости sidecar ставятся отдельным слоем для кэша пересборки.
# requirements.txt фиксирует curl_cffi>=0.13.0,<0.14: версия ставится бинарным
# manylinux-колесом под glibc (поэтому runtime-база Debian, а не Alpine).
COPY tools/pokshield/requirements.txt /app/tools/pokshield/requirements.txt
RUN /opt/pokshield/venv/bin/pip install --no-cache-dir --upgrade pip \
 && /opt/pokshield/venv/bin/pip install --no-cache-dir -r /app/tools/pokshield/requirements.txt

COPY --from=builder --chown=node:node /app/package.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages ./packages
COPY --chown=node:node tools/pokshield ./tools/pokshield

RUN mkdir -p /data && chown -R node:node /app /data

USER node
VOLUME ["/data"]
# Веб-панель по умолчанию выключена (web.enabled: false). Порт публикует compose,
# который включает панель через PKH_WEB_ENABLED=true; без токена панель на 0.0.0.0
# не поднимется (WebDashboardSecurityError), поэтому токен задаётся в compose.
EXPOSE 8787

# /healthz отвечает только когда веб-панель поднята (web.enabled / PKH_WEB_ENABLED).
# Когда она выключена, проверять HTTP нечего: живость процесса видна по exit-коду
# (ENTRYPOINT — сам бот). Когда включена — проверяем реальный /healthz.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "if (String(process.env.PKH_WEB_ENABLED).toLowerCase() !== 'true') process.exit(0); const port = process.env.PKH_WEB_PORT || 8787; fetch('http://127.0.0.1:' + port + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "packages/app/dist/cli.js"]
CMD ["start", "--data-dir", "/data"]
