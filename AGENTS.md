# AGENTS.md — PlayerOK Harness (`pkh`)

This repository is **PlayerOK Harness (`pkh`)** — an independent, plugin-first OOP TypeScript automation harness for PlayerOK built on **Cordis 4**, **grammY**, **Zod**, **citty**, and **Node.js >= 22.13** (with built-in `node:sqlite` WAL support: the module stopped requiring `--experimental-sqlite` in v22.13.0/v23.4.0, and `@pkh/core` imports it statically, so 22.5–22.12 crash on import).

## Workspace Layout

- `packages/core` (`@pkh/core`): Cordis 4 foundation — domain types/enums, typed events (`declare module 'cordis'`), layered YAML configuration (`YamlConfigManager`: `settings.yaml`, chmod-`0600` `.credentials.yaml`, `profiles/<name>/pkh.patch.yaml`, `ConfigWatcher`), `StorageService` (JSON repository + optional built-in `node:sqlite` WAL backend + `IdempotencyLedger`), `LogSinkService` (text & `pino` JSON with secret redaction), `SchedulerService` (`croner`), `BackupService` (gzip + SHA-256), `ExtensionRegistryService` (`ctx.extensions`), `BasePlugin` OOP SDK, `PluginManagerService` + `PluginSandbox` + `PluginSubprocessVerifier`, `AuditService`, `AccessService`, `BlacklistService`, `LockService`, `BootReportService`, `UpdaterService` (with SHA-256 checksum helpers).
- `packages/playerok` (`@pkh/adapter`): `PlayerokService` + `PlayerokTransport` (`MockPlayerokTransport`, `GraphQLPlayerokTransport` composed from `GraphQLHttpClient`, `GraphQLWsClient`, `ContractDriftGuard`, `OutboundMetricsTracker`, `TokenBucket`) and the antibot layer (`AntibotManager`, `PokshieldProcessManager`, `SidecarDriver`, `HttpDriver`).
- `tools/pokshield` (**not** a pnpm package): python >= 3.10 sidecar on `curl_cffi` (`requirements.txt` pins `curl_cffi>=0.13.0,<0.14`) used by the adapter's antibot layer to pass DDoS-Guard with a real Chrome TLS fingerprint. Node owns all PlayerOK logic; python only executes HTTP requests on loopback. The system `python3` on this machine (3.14.7) has **no** curl_cffi; the working interpreter is `../venv/bin/python` relative to `v2/` (3.12.13 + curl_cffi 0.13.0). `PokshieldProcessManager` auto-detects it as `PKH_PYTHON` → `<parent of v2>/venv` → `<parent of v2>/.venv` → `python3`; an explicit path comes from `playerok.api.antibot.python` / `PKH_ANTIBOT_PYTHON`. Default provider chain is `curl-cffi` → `browser` → `direct` (`flaresolverr` is appended only when it is enabled and its URL is set). The whole bypass contract lives in the `settings.yaml` schema — `enabled`, `mode`, `python`, `impersonate`, `port`, `providers`, `max_attempts` (0–8, 0 = all), `browser.{enabled,chrome}`, `flaresolverr.{enabled,url}` — and `PKH_ANTIBOT_*` env vars are priority overrides (`PROVIDERS` CSV, `MAX_ATTEMPTS`, `BROWSER_ENABLED`, `CHROME`, `FLARESOLVERR_ENABLED`, `FLARESOLVERR_URL`); invalid env values are ignored instead of resetting the file. `flaresolverr.enabled` defaults to **false**, so a URL alone does not put it into the chain.
- `packages/plugin-retry-queue` (`@pkh/plugin-retry-queue`): `RetryQueueService` composed from `RetryQueueStoreRepository` and `RetryLeaseManager` (leases, heartbeats, exponential backoff + jitter, Dead-Letter Queue).
- `packages/plugin-analytics` (`@pkh/plugin-analytics`): `AnalyticsService` composed from `AnalyticsLedgerRepository` and `ProfitCalculator` (`net = gross - fees`, 400-day retention).
- `packages/plugin-automation` (`@pkh/plugin-automation`): OOP `BasePlugin`-based automation plugins (orders cache, blacklist, messages/commands, reservation-based auto-delivery + deal hooks, auto-complete, auto-restore, day/night auto-bump, auto-withdrawal, notifications + external channels).
- `packages/plugin-telegram` (`@pkh/plugin-telegram`): `TelegramService` on grammY (`apiThrottler` + `autoRetry`), modular routers (`TelegramAccessController`, `TelegramFsmHandler`, `TelegramSettingsRouter`, `TelegramSystemPanelController`, `TelegramSetupWizardController` `/wizard`), modular keyboards (`keyboards/`).
- `packages/plugin-web` (`@pkh/plugin-web`): `WebDashboardService` (read-only observability + Prometheus `/metrics` + SSE `/events` + `/api/widgets`) and CSRF/CSP-protected Web Admin Panel (`/admin` + `POST /api/admin/*`).
- `packages/app` (`@pkh/app`): `createApplication` bootstrap, multi-mode `SetupWizard` (CLI / Web localhost / Telegram), `doctor`, and `citty`-based `pkh` CLI (`start`, `setup`, `config`, `plugins`, `backup`, `migrate`, `doctor`, `import-config`).

## Coding & Safety Conventions

1. **Plugin-first OOP**: Every feature is a Cordis 4 `Service` or `BasePlugin` subclass declaring explicit `inject = [...]`.
2. **Error isolation**: Wrap async handlers in `try/catch` and log via `ctx.logger('<scope>')`.
3. **Reversible effects**: Register timers, watchers, sockets, and extensions inside `ctx.effect(() => { ... return () => cleanup(); })`.
4. **Concurrency & idempotency**: Use `ctx.storage.runExclusive(storeKey, fn)` / `runTransaction()` and check `isDealDelivered` / `isDealCompleted` before side effects.
5. **No secret leaks**: Store secrets in `.credentials.yaml` (`0600`) or `PKH_*` env vars; never persist env-owned secrets back to disk or leak them into logs/snapshots.
6. **Controlled anti-bot bypass via local sidecar**: PlayerOK's DDoS-Guard rejects plain Node HTTP (`403` + JS challenge), so `GraphQLPlayerokTransport` may delegate HTTP to the local `tools/pokshield` python sidecar (`curl_cffi`, real Chrome TLS fingerprint) — a deliberate owner decision. The bypass is opt-out (`playerok.api.antibot.mode`: `off` | `auto` | `always`, default `auto`), loopback-only, token-protected, and never contains PlayerOK business logic; direct HTTP remains the default and `BotCheckDetectedError` is still raised when no sidecar is usable. Never add other bypasses (external proxies, fingerprint spoofing outside this sidecar, credential sharing).

## Verification Commands

```bash
# все команды ниже запускаются из v2/ (git-корень этого чекаута)
pnpm clean && pnpm build && pnpm lint && pnpm typecheck && pnpm test

# python sidecar (offline unittest with a fake upstream, ~2 s, no network):
# единственный интерпретатор с curl_cffi на этой машине — ../venv/bin/python;
# системный python3 (3.14.7) пакета не имеет
../venv/bin/python -m unittest discover -s tools/pokshield/tests

# fresh machine: venv кладётся рядом с v2/, его и находит PokshieldProcessManager
python3 -m venv ../venv
../venv/bin/python -m pip install -r tools/pokshield/requirements.txt
```

## Packaging, Docker & CI

- **Dockerfile**: two stages. Builder = `node:22-alpine` + pnpm; runtime =
  `node:22-bookworm-slim` because `curl_cffi` ships manylinux (glibc) wheels.
  The runtime installs `python3`/`python3-venv`, creates `/opt/pokshield/venv`,
  `pip install -r tools/pokshield/requirements.txt` and exports
  `PKH_ANTIBOT_PYTHON=/opt/pokshield/venv/bin/python` (core maps that env var onto
  `playerok.api.antibot.python`). Chrome is **not** in the image, so the `browser`
  provider is unavailable inside containers.
- **`.dockerignore`**: ignores `**/node_modules`, `**/dist`, `**/*.tsbuildinfo`,
  `data/`, `venv`, `__pycache__` — the build must compile from clean sources (a stale
  `tsconfig.tsbuildinfo` makes tsc skip emit). `tools/` is intentionally **not**
  ignored: the image copies `tools/pokshield`.
- **docker-compose.yml**: the web panel is enabled on `0.0.0.0` inside the container
  (published port would not reach a loopback bind), so `PKH_WEB_TOKEN` is mandatory —
  without it `WebDashboardService` throws `WebDashboardSecurityError` at startup.
  Keep the token in `.env` next to the compose file (git-ignored). On Linux the
  `./data` bind mount must be writable by uid 1000 (`node`), otherwise config writes
  fail. `flaresolverr` is an opt-in compose profile
  (`docker compose --profile flaresolverr up -d`), activated for the bot via **both**
  `PKH_ANTIBOT_FLARESOLVERR_ENABLED=true` and
  `PKH_ANTIBOT_FLARESOLVERR_URL=http://flaresolverr:8191` (the provider is off by
  default; a URL alone is not enough).
- **HEALTHCHECK** probes `/healthz` only when `PKH_WEB_ENABLED=true`; with the panel
  off it reports healthy and process liveness is covered by the bot's exit code.
- **CI** (`.github/workflows/ci.yml`): `verify` (Node 22.13 + 24: build, lint,
  typecheck, Vitest coverage, CLI smoke) and `sidecar` (python 3.10 + 3.12: installs
  `curl_cffi` from `tools/pokshield/requirements.txt`, runs the offline unittest
  suite). Node 22.13 is pinned because it is the first 22.x with unflagged
  `node:sqlite`.
- **Release** (`.github/workflows/release.yml`): the tarball includes `tools/`
  (sidecar) and `.dockerignore`, and excludes `*.tsbuildinfo` — without it the
  recipient's tsc would consider the shipped build fresh and skip emit.
- **dependabot**: npm (root), pip (`/tools/pokshield`) and github-actions updates.
- **scripts/**: `install.sh` checks Node >= 22.13, builds, then creates `../venv` and
  installs `requirements.txt` (failure is a warning, not an error: the bot still runs
  with direct HTTP). `start_mac.command`/`start.bat` probe `curl_cffi` and warn
  honestly when the bypass is unavailable.
