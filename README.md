# PlayerOK Harness (`pkh`)

Модульный, расширяемый **OOP-харнесс автоматизации для PlayerOK** на **TypeScript 5**, **Cordis 4**, **grammY** и **Zod** со слоистой YAML-конфигурацией в стиле DeepSeek Harness, интерактивным мастером настройки (CLI / Web / Telegram) и полноценным Plugin SDK.

---

## Ключевые возможности

- **Слоистая YAML-конфигурация (без `.env`-хаоса)**:
  - `settings.yaml` — чистая структурная конфигурация без секретов;
  - `.credentials.yaml` (`chmod 0600`) — изолированное хранилище токенов, cookies и паролей;
  - `profiles/<name>/pkh.patch.yaml` — оверлеи профилей (`--profile prod`, `--profile dev`);
  - `pkh config dump` / `pkh --dump-config` — просмотр скомпилированного конфига с редакцией секретов.
- **Мастер первичной настройки в 3 режимах (`pkh setup`)**:
  - **🖥️ CLI** (`@clack/prompts` + `picocolors`) — пошаговый интерактивный терминал с пресетами;
  - **🌐 Web (localhost)** — локальный браузерный мастер настройки (`http://127.0.0.1:8788`) с тёмной/светлой темой, CSRF-защитой и живой валидацией;
  - **🤖 Telegram Setup Mode** — быстрый запуск с токеном и дальнейшая настройка кнопками прямо в Telegram.
- **OOP-архитектура и Cordis 4 Plugin SDK**:
  - Абстрактный класс `BasePlugin` и реестр точек расширения `ctx.extensions` (`ExtensionRegistryService`);
  - Внешние `.mjs`-плагины могут добавлять **чат-команды**, **deal-хуки (middleware автовыдачи)**, **виджеты веб-дашборда**, **кнопки действий в Telegram** и **каналы уведомлений** — всё автоматически отключается при выгрузке плагина;
  - Генератор шаблона плагина: `pkh plugins create <name>`;
  - Capability-песочница (`PluginSandbox`), subprocess-проверка (`PluginSubprocessVerifier`) и строгая проверка целостности SHA-256 (`plugins.strict_integrity`).
- **Надёжность денежных и складских операций**:
  - Резервирование поштучных ключей до сетевой отправки (`reserve → send → settle`), персистентная очередь повторов с lease-арендой, heartbeat и Dead-Letter Queue (`@pkh/plugin-retry-queue`);
  - Журнал аудита (append-only JSONL с `fsync` и редакцией секретов), чистая прибыль (`net = gross - fees`), read-only веб-дашборд с SSE-реплеем и `/metrics` (Prometheus);
  - Автоматическое восстановление после Telegram flood-wait `429` и `5xx` через `@grammyjs/auto-retry`.

---

## Архитектура

```mermaid
flowchart LR
  CLI["@pkh/app<br/>CLI · SetupWizard · Bootstrap"] --> CORE["@pkh/core<br/>Cordis 4 · YamlConfigManager · Extensions · BasePlugin"]
  CORE --> ADAPTER["@pkh/adapter<br/>PlayerokService · GraphQL/WS · RateLimit · ContractGuard"]
  CORE --> RQ["@pkh/plugin-retry-queue<br/>Leases · Heartbeat · DLQ"]
  CORE --> AUTO["@pkh/plugin-automation<br/>OOP BasePlugin Suite · Stock Reserve"]
  CORE --> AN["@pkh/plugin-analytics<br/>Gross / Fees / Net / Top Items"]
  CORE --> TG["@pkh/plugin-telegram<br/>grammY · auto-retry · Controllers"]
  CORE --> WEB["@pkh/plugin-web<br/>WebAuth · SseEventHub · Collectors · Widgets"]
```

| Пакет | Ответственность | Ключевые классы |
|---|---|---|
| `@pkh/core` | Ядро Cordis 4, YAML-конфиг, песочница, SDK расширений | `StorageService`, `YamlConfigManager`, `CredentialsStore`, `ProfilePatchLoader`, `ExtensionRegistryService`, `BasePlugin`, `PluginManagerService`, `PluginSandbox`, `AuditService` |
| `@pkh/adapter` | Транспорт PlayerOK (HTTP APQ + `graphql-transport-ws` + Mock) | `PlayerokService`, `GraphQLPlayerokTransport`, `ContractDriftGuard`, `OutboundMetricsTracker`, `TokenBucket` |
| `@pkh/plugin-automation` | Бизнес-автоматизация на `BasePlugin` и `Service` | `AutoDeliveryService`, `AutoRestoreService`, `AutoBumpService`, `AutoWithdrawalService`, `OrdersCachePlugin`, `BlacklistGuardPlugin`, `ChatMessagesPlugin`, `AutoCompletePlugin`, `NotificationsPlugin` |
| `@pkh/plugin-retry-queue` | Персистентная очередь повторов и DLQ | `RetryQueueService` |
| `@pkh/plugin-analytics` | Финансовая аналитика (выручка, комиссии, чистая прибыль, выводы) | `AnalyticsService` |
| `@pkh/plugin-telegram` | Панель управления и уведомления в Telegram | `TelegramService`, `TelegramAccessController`, `TelegramFsmHandler`, `TelegramSystemPanelController` |
| `@pkh/plugin-web` | Read-only дашборд, SSE, `/metrics`, виджеты плагинов | `WebDashboardService`, `WebAuthManager`, `SseEventHub`, `DashboardDataCollector` |
| `@pkh/app` | CLI, бутстрап, диагностика и 3-режимный мастер настройки | `SetupWizard`, `WebSetupServer`, `SetupPresetCatalog`, `createApplication` |

---

## Быстрый старт

### Требования
- **Node.js >= 22.12** (LTS 22 или 24)
- **pnpm** (активируется через `corepack enable`)

### Установка и сборка

```bash
pnpm install
pnpm build
```

### Первый запуск и мастер настройки

```bash
# Интерактивный выбор режима настройки (CLI / Web localhost / Telegram)
pnpm pkh setup

# Или сразу конкретный режим:
pnpm pkh setup --mode cli
pnpm pkh setup --mode web --setup-port 8788
pnpm pkh setup --mode telegram
```

### Запуск бота

```bash
# Обычный запуск
pnpm pkh start

# Запуск с конкретным профилем (profiles/prod/pkh.patch.yaml)
pnpm pkh start --profile prod

# Демо-прогон без реальных сетевых запросов
pnpm pkh start --dry-run --simulate --no-telegram
```

---

## Структура конфигурации

```text
<dataDir>/
├── settings.yaml                  # Структурные настройки (можно хранить/шарить)
├── .credentials.yaml              # Секреты (chmod 0600, в .gitignore)
├── profiles/
│   └── prod/
│       └── pkh.patch.yaml         # Профильный overlay поверх settings.yaml
├── bot_settings/                  # Правила автовыдачи, шаблоны, ЧС, биндинги
├── bot_data/                      # Кэш сделок, очередь повторов, аудит, хэши плагинов
└── plugins/                       # Внешние .mjs/.js плагины
```

Полезные команды конфигурации и диагностики:

```bash
pnpm pkh config dump [--profile prod]   # Скомпилированный YAML-конфиг (секреты скрыты)
pnpm pkh config path                    # Пути к файлам конфигурации
pnpm pkh config profiles                # Список доступных профилей
pnpm pkh doctor [--json]                # Офлайн-диагностика готовности и целостности
```

> При обновлении со старых версий файл `bot_settings/config.json` автоматически мигрирует в `settings.yaml` + `.credentials.yaml` при первом чтении.

---

## Создание собственных плагинов (Plugin SDK)

Сгенерируйте готовый OOP-плагин одной командой:

```bash
pnpm pkh plugins create vip-helper
```

Пример плагина на базе `BasePlugin` ([plugins-example/hello-plugin.mjs](./plugins-example/hello-plugin.mjs)):

```js
import { BasePlugin, z } from '@pkh/core';

export const meta = {
  id: 'vip-helper',
  name: 'VIP Helper',
  version: '1.0.0',
};

export const Config = z.object({
  greeting: z.string().default('Привет, VIP-покупатель!'),
});

export default class VipHelperPlugin extends BasePlugin {
  static meta = meta;
  static inject = ['playerok'];

  onStart() {
    this.registerChatCommand({
      trigger: '!vip',
      description: 'VIP-приветствие',
      handler: async ({ reply }) => reply(this.config.greeting),
    });

    this.registerDealHook({
      id: 'vip-audit',
      afterDelivery: (event, delivered) => {
        this.log.info(`Сделка ${event.deal.id}: delivered=${delivered}`);
      },
    });

    this.registerWebWidget({
      id: 'vip-card',
      title: 'VIP Helper',
      render: () => ({ summary: this.config.greeting, metrics: { status: 'ok' } }),
    });

    this.registerTelegramAction({
      id: 'ping',
      label: '🧩 VIP Helper: статус',
      execute: () => '✅ VIP Helper работает!',
    });
  }
}
```

Все зарегистрированные команды, хуки, виджеты и кнопки привязаны к `ctx.effect()` Cordis 4 и автоматически удаляются при выключении или горячей перезагрузке плагина. См. также пример внешнего канала уведомлений [plugins-example/webhook-notifier.mjs](./plugins-example/webhook-notifier.mjs) (Discord / Slack / Webhook).

---

## SQLite WAL, Web Admin Panel, Backup, Cron и Docker

- **Встроенный `node:sqlite` WAL (`storage.backend: sqlite`)** — ACID-транзакции без нативной компиляции (`node-gyp`). Перенести существующие JSON-хранилища:
  ```bash
  pnpm pkh migrate sqlite
  pnpm pkh start --storage sqlite
  ```
- **Web Admin Panel (`/admin`)** — интерактивное управление переключателями автоматизации, плагинами, правилами авто-выдачи, чёрным списком и Dead-Letter Queue с CSRF-защитой, строгим CSP (`nonce` + `require-trusted-types-for 'script'`), нативными `<dialog>` и тостами `popover="manual"`.
- **Telegram `/wizard` + `@grammyjs/transformer-throttler`** — пошаговый мастер настройки прямо в Telegram-чате + защита от flood-лимитов API.
- **CLI на `citty` (`config validate`, `config diff`, `backup create/restore`)**:
  ```bash
  pnpm pkh config validate --json
  pnpm pkh config diff --profile prod
  pnpm pkh backup create [--include-credentials]
  pnpm pkh backup restore --from ./backups/pkh-backup-....pkhbackup.gz
  ```
- **Cron-планировщик (`ctx.scheduler` на `croner`)**, **hot-reload конфига (`ConfigWatcher`)** и **структурные JSON-логи (`pino`, `logs.format: json` / `PKH_LOG_FORMAT=json`)** с автоматическим редактированием секретов.
- **Docker & Compose** — multi-stage [Dockerfile](./Dockerfile) (`node:22-alpine`, non-root, `HEALTHCHECK` на `/healthz`) и [docker-compose.yml](./docker-compose.yml):
  ```bash
  docker compose up -d --build
  ```

---

## Разработка и CI

```bash
pnpm clean
pnpm build
pnpm lint
pnpm typecheck
pnpm test
pnpm test:coverage
```

GitHub Actions (`.github/workflows/ci.yml`) автоматически проверяет холодный `build`, `lint`, `typecheck`, весь тестовый набор Vitest с coverage, аудит зависимостей и CLI smoke-тесты на **Node 22** и **Node 24**. Релизный workflow (`.github/workflows/release.yml`) по тегу `v*` собирает архив и `SHA256SUMS.txt`. Для pre-commit хуков настроен `simple-git-hooks` (`pnpm lint && pnpm typecheck`).

## Лицензия

MIT — см. [LICENSE](./LICENSE).
