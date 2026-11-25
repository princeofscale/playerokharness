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

COPY packages ./packages
RUN pnpm build && pnpm prune --prod

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PKH_DATA_DIR=/data
ENV PKH_LOG_FORMAT=json

RUN mkdir -p /data && chown -R node:node /app /data

COPY --from=builder --chown=node:node /app/package.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages ./packages

USER node
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PKH_WEB_PORT || 8787) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "packages/app/dist/cli.js"]
CMD ["start", "--data-dir", "/data"]
