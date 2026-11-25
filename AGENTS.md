# AGENTS.md — PlayerOK Harness (`pkh`)

This repository is **PlayerOK Harness (`pkh`)** — an independent, plugin-first OOP TypeScript automation harness for PlayerOK built on **Cordis 4**, **grammY**, **Zod**, **citty**, and **Node.js >= 22.12** (with built-in `node:sqlite` WAL support).

## Workspace Layout

- `packages/core` (`@pkh/core`): Cordis 4 foundation — domain types/enums, typed events (`declare module 'cordis'`), layered YAML configuration (`YamlConfigManager`: `settings.yaml`, chmod-`0600` `.credentials.yaml`, `profiles/<name>/pkh.patch.yaml`, `ConfigWatcher`), `StorageService` (JSON repository + optional built-in `node:sqlite` WAL backend + `IdempotencyLedger`), `LogSinkService` (text & `pino` JSON with secret redaction), `SchedulerService` (`croner`), `BackupService` (gzip + SHA-256), `ExtensionRegistryService` (`ctx.extensions`), `BasePlugin` OOP SDK, `PluginManagerService` + `PluginSandbox` + `PluginSubprocessVerifier`, `AuditService`, `AccessService`, `BlacklistService`, `LockService`, `BootReportService`, `UpdaterService` (with SHA-256 checksum helpers).
- `packages/playerok` (`@pkh/adapter`): `PlayerokService` + `PlayerokTransport` (`MockPlayerokTransport`, `GraphQLPlayerokTransport` composed from `GraphQLHttpClient`, `GraphQLWsClient`, `ContractDriftGuard`, `OutboundMetricsTracker`, `TokenBucket`).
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
6. **No anti-bot bypasses**: `GraphQLPlayerokTransport` strictly uses standard HTTP/WS requests and raises `BotCheckDetectedError` cleanly if gated.

## Verification Commands

```bash
pnpm clean && pnpm build && pnpm lint && pnpm typecheck && pnpm test
```
