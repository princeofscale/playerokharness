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
- **Контролируемый обход антибота DDoS-Guard** — локальный python-sidecar `tools/pokshield` на `curl_cffi` (TLS-отпечаток реального Chrome), режимы `off` / `auto` / `always`, включён в Docker-образ (см. [раздел ниже](#антибот-ddos-guard--curl_cffi)).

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
| `@pkh/adapter` | Транспорт PlayerOK (HTTP APQ + `graphql-transport-ws` + Mock + антибот-sidecar) | `PlayerokService`, `GraphQLPlayerokTransport`, `AntibotManager`, `PokshieldProcessManager`, `SidecarDriver`, `ContractDriftGuard`, `OutboundMetricsTracker`, `TokenBucket` |
| `@pkh/plugin-automation` | Бизнес-автоматизация на `BasePlugin` и `Service` | `AutoDeliveryService`, `AutoRestoreService`, `AutoBumpService`, `AutoWithdrawalService`, `OrdersCachePlugin`, `BlacklistGuardPlugin`, `ChatMessagesPlugin`, `AutoCompletePlugin`, `NotificationsPlugin` |
| `@pkh/plugin-retry-queue` | Персистентная очередь повторов и DLQ | `RetryQueueService` |
| `@pkh/plugin-analytics` | Финансовая аналитика (выручка, комиссии, чистая прибыль, выводы) | `AnalyticsService` |
| `@pkh/plugin-telegram` | Панель управления и уведомления в Telegram | `TelegramService`, `TelegramAccessController`, `TelegramFsmHandler`, `TelegramSystemPanelController` |
| `@pkh/plugin-web` | Read-only дашборд, SSE, `/metrics`, виджеты плагинов | `WebDashboardService`, `WebAuthManager`, `SseEventHub`, `DashboardDataCollector` |
| `@pkh/app` | CLI, бутстрап, диагностика и 3-режимный мастер настройки | `SetupWizard`, `WebSetupServer`, `SetupPresetCatalog`, `createApplication` |

---

## Быстрый старт

### Требования
- **Node.js >= 22.13** (LTS 22.13+ или 24): встроенный `node:sqlite` перестал требовать
  флаг `--experimental-sqlite` именно в v22.13.0 (в 23-й ветке — v23.4.0), а `@pkh/core`
  импортирует его статически — на 22.5–22.12 бот падает при импорте.
- **pnpm** (активируется через `corepack enable`).
- **python >= 3.10 + `curl_cffi`** — только для обхода антибота DDoS-Guard; без него бот
  работает с прямым HTTP (см. [Антибот](#антибот-ddos-guard--curl_cffi)).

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

Для веб-мастера откройте локальный адрес, который напечатает CLI. Настройки
остаются в форме до шага «Проверка и сохранение». Telegram необязателен: на
первом шаге можно выбрать только веб-панель.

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

Что важно про эти команды:

- `config dump` редактирует не только токены/cookies, но и **пароли внутри прокси**
  (`playerok.api.proxy`, `telegram.api.proxy`) — иначе `user:pass@host:port` утекал бы
  в логи и баг-репорты;
- `config validate` читает `.credentials.yaml` в **строгом** режиме: повреждённый или
  нечитаемый файл секретов становится ошибкой, а не молчаливым «ок»;
- невалидные env-переопределения не перетирают рабочий конфиг: неизвестный
  `PKH_ANTIBOT_MODE`, порт вне `0..65535`, `max_attempts` вне `0..8` и пустой
  `PKH_ANTIBOT_PROVIDERS` игнорируются, значение из `settings.yaml` остаётся.

---

## Антибот (DDoS-Guard / curl_cffi)

PlayerOK стоит за **DDoS-Guard**: прямой запрос Node.js (`fetch`/undici) получает
`403` и JS-challenge `/.well-known/ddos-guard/js-challenge/`, **даже если cookies
свежие** — фильтр смотрит на TLS/HTTP2-отпечаток клиента, IP и `User-Agent`.

Признак проверки — **HTML-challenge в теле ответа** (сигнатуры вида
`/.well-known/ddos-guard/js-challenge/`, `DDoS-Guard`, Cloudflare-заглушка), а не
заголовок `server: ddos-guard`: гейтвей отдаёт его и на `200 OK`.

Поэтому v2 умеет отправлять запросы к playerok.com через локальный
**python-sidecar** `tools/pokshield` на `curl_cffi` с отпечатком реального Chrome.
Node остаётся единственным владельцем бизнес-логики; python только выполняет
HTTP-запрос (loopback `127.0.0.1`, одноразовый токен, лимит размера тела) — это
осознанное решение владельца проекта, а не скрытый обход аутентификации: cookies
по-прежнему обязательны.

### Требования и установка

- **python >= 3.10** и пакет **`curl_cffi`** (проверено на `curl_cffi 0.13.0`,
  python 3.12.13). Ставьте в venv рядом с `v2/` — именно его sidecar находит
  автоматически, и именно его создаёт `scripts/install.sh`:

  ```bash
  # из каталога v2/
  python3 -m venv ../venv
  ../venv/bin/python -m pip install -r tools/pokshield/requirements.txt
  ```

  Системный `pip install` на Debian/Ubuntu часто упирается в PEP 668
  (`externally-managed-environment`), поэтому venv — рекомендуемый путь.
  Sidecar ищет python в порядке `PKH_PYTHON` → `../venv/bin/python` (каталог выше
  `v2/`) → `../.venv/bin/python` → `python3`; явный путь задаётся в
  `playerok.api.antibot.python` или `PKH_ANTIBOT_PYTHON`.
- `requirements.txt` фиксирует диапазон `curl_cffi>=0.13.0,<0.14`: 0.13.x проверена
  замерами (профили `chrome`/`chrome124`/`safari` проходят, `chrome131` — нет),
  мажорные обновления могут сменить набор профилей.
- если curl_cffi не установлен, бот продолжает работать как раньше: прямой HTTP и
  честный `BotCheckDetectedError` без маскировки причины.

### Режимы

`playerok.api.antibot.mode`:

| mode | поведение |
|---|---|
| `always` | sidecar используется с первого запроса |
| `auto` (по умолчанию) | сначала прямой запрос; при `BotCheckDetectedError` — ровно один повтор через sidecar, далее соединение «липнет» к sidecar |
| `off` | sidecar выключен, поведение как раньше — `BotCheckDetectedError` возвращается вызывающему коду |

В режиме `auto` переключение на sidecar происходит **ровно один раз** за жизнь
транспорта и дальше остаётся «липким»; `always` вообще не делает прямой попытки.
Проверка определяется по HTML-challenge в теле, а не по заголовку
`server: ddos-guard` — он бывает и на успешном `200`.

Пример `settings.yaml`:

```yaml
playerok:
  api:
    requests_timeout: 30
    antibot:
      enabled: true         # false — полностью выключить sidecar
      mode: auto            # off | auto | always
      python: ""            # путь к python с curl_cffi; "" — автопоиск (<repo>/venv, python3)
      impersonate: ""       # профиль TLS-отпечатка; "" — ротация профилей
      port: 0               # порт sidecar на 127.0.0.1; 0 — свободный порт автоматически
      providers: []         # порядок обхода; [] — цепочка по умолчанию (curl-cffi -> browser -> direct)
      max_attempts: 0       # сколько провайдеров пробовать на запрос; 0 — всех (предел 8)
      browser:
        enabled: true       # headless Chrome по CDP — второй провайдер цепочки
        chrome: ""          # путь к Chrome; "" — PKH_ANTIBOT_CHROME -> PKH_CHROME -> системные пути
      flaresolverr:
        enabled: false      # внешний решатель по умолчанию выключен: включите вместе с url
        url: ""             # например http://127.0.0.1:8191
```

Профили отпечатка: при пустом `impersonate` sidecar ротирует
`chrome → chrome124 → chrome120 → safari` (на замерах `chrome131` получает 403 и
исключён); при challenge берётся следующий профиль, победитель запоминается.

`User-Agent`: через sidecar UA из Node-слоя **не отправляется вообще** — его всегда
подставляет curl_cffi под выбранный профиль. Это не косметика: UA обязан совпадать с
TLS-отпечатком. Замерено 2026-11-25 на одном и том же эндпоинте: Chrome-отпечаток без
UA → `200`; Chrome-отпечаток + Firefox-UA (`Mozilla/5.0 ... rv:160.0 Gecko/20100101
Firefox/160.0`) → `403` challenge; Chrome-отпечаток + `PlayerokHarness/2.0` → `403`.
Поэтому User-Agent нельзя задать нигде: поля нет ни в мастере настройки, ни в панели
Telegram, ни в env (`PKH_PLAYEROK_USER_AGENT` удалён), ни в `.credentials.yaml`;
ключ вырезан из схемы `settings.yaml` (старые файлы парсятся, лишний ключ игнорируется).
Прямой HTTP/WS-путь тоже всегда шлёт один и тот же дефолтный UA из `@pkh/adapter`.

Env-переопределения (контейнер / CI, приоритетнее `settings.yaml`):
`PKH_ANTIBOT_ENABLED`, `PKH_ANTIBOT_MODE`, `PKH_ANTIBOT_PYTHON`,
`PKH_ANTIBOT_IMPERSONATE`, `PKH_ANTIBOT_PORT`, `PKH_ANTIBOT_PROVIDERS`,
`PKH_ANTIBOT_MAX_ATTEMPTS`, `PKH_ANTIBOT_BROWSER_ENABLED`,
`PKH_ANTIBOT_CHROME` (`browser.chrome`), `PKH_ANTIBOT_FLARESOLVERR_ENABLED`,
`PKH_ANTIBOT_FLARESOLVERR_URL`, `PKH_PYTHON`.

Вся схема `playerok.api.antibot` доступна и в YAML, и через env: `providers`
(порядок обхода), `max_attempts` (`0..8`, `0` — все), `browser: {enabled, chrome}`,
`flaresolverr: {enabled, url}`. Env не ломает файл: неизвестный режим, порт вне
диапазона, `max_attempts` вне `0..8` и пустой список провайдеров игнорируются.
Важно: `flaresolverr.enabled` по умолчанию **`false`**, поэтому один только адрес
(`flaresolverr.url` или `PKH_ANTIBOT_FLARESOLVERR_URL`) не добавляет решатель в
цепочку — включайте его явно (`enabled: true` / `PKH_ANTIBOT_FLARESOLVERR_ENABLED=true`).

Прокси: sidecar использует тот же `playerok.api.proxy`, что и прямой путь — прокси
передаётся python-процессу аргументом `--proxy` при старте. При смене
`playerok.api.proxy` sidecar перезапускается с новым значением, так что IP-адрес
запроса остаётся согласован с cookies.

### Мастера настройки

В веб-мастере на шаге «Подключение к PlayerOK» кнопка «Проверить подключение»
показывает результат прямо под формой. Проверка не изменяет данные аккаунта.

### Диагностика

- `pnpm pkh doctor` — офлайн-диагностика конфигурации и целостности;
- `GET http://127.0.0.1:<port>/healthz` на sidecar — статус `{ok, python, curl_cffi,
  impersonate, requests, challenges}`; при `port: 0` фактический порт выбирается
  автоматически и пишется в лог.

### Docker

Образ [Dockerfile](./Dockerfile) собирается на `node:22-bookworm-slim` (glibc:
нужны бинарные manylinux-колёса `curl_cffi`), ставит `python3` и
`pip install -r tools/pokshield/requirements.txt` в `/opt/pokshield/venv`, копирует
`tools/pokshield` и уже задаёт `PKH_ANTIBOT_PYTHON` — на хосте ничего устанавливать
не нужно. Range `curl_cffi>=0.13.0,<0.14` задан в `requirements.txt` и попадает в
образ без изменений.

Что важно знать про образ:

- Каталог `tools/` намеренно **не** исключён в [.dockerignore](./.dockerignore):
  без него sidecar нечего запускать. Исключены python-кэши (`__pycache__`, `*.pyc`),
  `**/node_modules`, `**/dist`, `**/*.tsbuildinfo`, каталог данных `data/` и
  локальные venv — сборка идёт из чистых исходников, а не из чужой сборки.
- **Веб-панель в образе по умолчанию выключена** (`web.enabled: false`), поэтому
  `EXPOSE 8787` — это подсказка: панель поднимается только при
  `PKH_WEB_ENABLED=true`. `HEALTHCHECK` честно проверяет `/healthz` только когда
  панель включена; при выключенной он возвращает «здоров» — живость процесса и так
  видна по exit-коду самого бота.
- В [docker-compose.yml](./docker-compose.yml) панель включена и слушает `0.0.0.0`
  внутри контейнера (иначе опубликованный порт до неё не доходит), поэтому **токен
  обязателен**: без `PKH_WEB_TOKEN` сервис бросает `WebDashboardSecurityError` и
  контейнер падает на старте. Создайте `.env` рядом с compose-файлом:
  `printf 'PKH_WEB_TOKEN=%s\n' "$(openssl rand -hex 24)" > .env`.
- Chrome в образ не ставится: провайдер `browser` в контейнере недоступен, цепочка
  работает через `curl-cffi` (и `flaresolverr`, если он включён и задан его адрес).
  Бесполезное предупреждение о ненайденном Chrome можно убрать:
  `PKH_ANTIBOT_BROWSER_ENABLED=false`.
- На Linux каталог `./data` монтируется в контейнер под пользователем `node`
  (uid 1000); создайте его заранее с нужным владельцем:
  `mkdir -p data && sudo chown -R 1000:1000 data`.

### Провайдеры обхода и порядок `PKH_ANTIBOT_PROVIDERS`

Обход собран из сменных провайдеров — `AntibotProvider` из
[`src/antibot/provider.ts`](./packages/playerok/src/antibot/provider.ts). Семейство
говорит, чем провайдер решает проверку:

| семейство | как работает | пример |
|---|---|---|
| `http` | обычный HTTP-клиент с подменённым TLS/HTTP2-отпечатком | локальный python-sidecar `curl-cffi` (`tools/pokshield`) |
| `browser` | запрос выполняет настоящий браузер, JS-челлендж решается сам | headless Chrome по CDP |
| `solver` | внешний сервис отдаёт уже готовый HTTP-ответ | FlareSolverr (`POST /v1`) |

Порядок перебора задаётся списком id в `playerok.api.antibot.providers` (YAML) или
через запятую в `PKH_ANTIBOT_PROVIDERS` (env приоритетнее). По умолчанию:
**`curl-cffi` → `browser` → `direct`**; `flaresolverr` добавляется в конец, если он
включён (`flaresolverr.enabled: true`) и задан его адрес — иначе его в цепочке нет.
Сколько провайдеров максимум пробовать на один запрос, решает
`playerok.api.antibot.max_attempts` / `PKH_ANTIBOT_MAX_ATTEMPTS` (`0` — все, предел `8`).
Первый провайдер, который прошёл прогрев, становится «липким» для последующих
запросов; `direct` липким не бывает — это аварийный выход, а не доказательство
обхода. Провайдер, который не может обслужить запрос (не поднялся процесс, тело
неподдержанного типа, недоступен внешний сервис), отвечает
`AntibotUnavailableError` — это не проблема PlayerOK, и цепочка просто берёт
следующего. `BotCheckDetectedError` означает, что PlayerOK показал
антибот-заглушку: обход не сработал, и ротация тоже идёт дальше. Провайдер
`flaresolverr` принято ставить последним: он единственный ходит наружу, поэтому
его включают, когда локальные векторы не проходят.

Неизвестное имя в списке пропускается с предупреждением в лог (доступны ровно
`curl-cffi`, `browser`, `flaresolverr` и `direct`).

#### Требования к Chrome (провайдер `browser`)

`BrowserProvider` запускает настоящий Chrome в `--headless=new`, даёт ему пройти
JS-челлендж DDoS-Guard и выполняет запрос `fetch` **из контекста страницы
playerok.com** — поэтому origin, cookies и отпечаток совпадают идеально.

- Нужен установленный **Chrome или Chromium** (флаг `--headless=new` есть начиная
  с Chrome 112; UA берётся из реального `--version`, так что «HeadlessChrome» в
  запросах не появляется).
- Поиск бинарника по приоритету: `playerok.api.antibot.browser.chrome` (YAML) →
  `PKH_ANTIBOT_CHROME` → `PKH_CHROME` → `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`
  (macOS) → `google-chrome` / `chromium` / `chrome` в `PATH`.
  Выключить провайдера целиком: `browser.enabled: false` /
  `PKH_ANTIBOT_BROWSER_ENABLED=false`.
- Профиль — временный `--user-data-dir`, удаляется при остановке провайдера;
  дополнительно выставляется `--disable-blink-features=AutomationControlled`.
- Провайдер обслуживает **только тот же origin**, что и страница PlayerOK
  (`supportsCrossOrigin: false`): CDN-загрузки и сторонние URL идут следующим
  провайдером цепочки.
- Chrome **не устанавливается в Docker-образ** (см. ниже) — в контейнере цепочка
  фактически начинается с `curl-cffi`. Провайдер специально **не** добавляет
  `--no-sandbox`, поэтому запуск из-под root без sandbox'а не поддерживается.
- Если Chrome не найден, провайдер не создаётся, в лог уходит warn, и цепочка
  продолжается со следующего провайдера — падения нет.

#### FlareSolverr: внешний сервис-решатель

`FlareSolverrProvider` (`src/antibot/flaresolverr-provider.ts`) — семейство
`solver`, `supportsBinary: false`, `supportsCrossOrigin: true`. Браузер живёт в
отдельном сервисе, Node только отдаёт ему адрес запроса и забирает готовый ответ.
Контракт сервиса, на который опирается провайдер:

- `POST {base}/v1` с `{cmd: 'request.get'|'request.post', url, maxTimeout,
  cookies: [{name, value}], postData}`;
- ответ `{status: 'ok'|'error', message, solution: {url, status, headers,
  response, cookies, userAgent}, startTimestamp, endTimestamp, version}`;
- `GET /health` → `{"status":"ok"}`.

Адрес: `playerok.api.antibot.flaresolverr.url` → `PKH_ANTIBOT_FLARESOLVERR_URL` →
`http://127.0.0.1:8191` (пустой или некорректный адрес — `AntibotUnavailableError`).
Включение: `flaresolverr.enabled: true` / `PKH_ANTIBOT_FLARESOLVERR_ENABLED=true`;
при `enabled: false` (по умолчанию) провайдер не попадает в цепочку даже с адресом.
`timeoutMs` — таймаут решения и всего запроса к сервису (по умолчанию 90 000 мс), он
же уходит в `maxTimeout`.

Что важно знать про этот провайдер:

- **GET** → `request.get`; **любой другой метод** → `request.post` с `postData`
  (`string` как есть, `URLSearchParams` — формой). Библиотечные заголовки через
  сервис не передаются: `content-type` POST-а задаёт сам FlareSolverr, поэтому это
  действительно последний рубеж, а не замена локальным векторам.
- **Бинарные тела не поддерживаются** (`supportsBinary: false`): при `FormData`,
  `Blob`, `ReadableStream` или буфере провайдер сразу отвечает
  `AntibotUnavailableError`, не изобретая кодировок, — multipart-загрузку должен
  взять провайдер, который это умеет.
- `solution.status` становится статусом `Response`, `solution.response` — телом,
  headers копируются; `set-cookie` из `solution.cookies` в ответ не попадает, а
  уходит в cookie-sync (`onCookiesUpdated(header, names)`) и дополняет следующие
  запросы (`cf_clearance`/`__ddg*`, полученные решением, иначе терялись бы).
- Challenge в теле (`detectChallenge`) → `BotCheckDetectedError`. `status: 'error'`,
  HTTP 5xx, таймаут, недоступный сервис и битый JSON → `AntibotUnavailableError`
  (для `status: 'error'` — с сообщением сервиса).
- `health()` синхронный по контракту, поэтому доступность кешируется на 5 с:
  проверяет `warmup()` (`GET /health`), дальше результат переиспользуется. После
  трёх подряд инфраструктурных отказов провайдер уходит в кулдаун на 30 с и не
  дёргает мёртвый сервис; `reset()` снимает кулдаун и забывает cookies решения.

Проверить вживую (нужен Docker и свободный порт `8191`):

```bash
docker run -d --name flaresolverr -p 8191:8191 \
  ghcr.io/flaresolverr/flaresolverr:latest
curl -s http://127.0.0.1:8191/health   # {"status":"ok"}
curl -s -X POST http://127.0.0.1:8191/v1 \
  -H 'content-type: application/json' \
  -d '{"cmd":"request.get","url":"https://playerok.com/","maxTimeout":60000}'
# остановить: docker stop flaresolverr && docker rm flaresolverr
```

В [docker-compose.yml](./docker-compose.yml) тот же сервис описан под профилем
`flaresolverr` (по умолчанию профиль выключен, порт `8191` публикуется только на
loopback хоста). Включается так:

```bash
# в .env рядом с docker-compose.yml добавьте две строки:
#   PKH_ANTIBOT_FLARESOLVERR_ENABLED=true
#   PKH_ANTIBOT_FLARESOLVERR_URL=http://flaresolverr:8191
docker compose --profile flaresolverr up -d --build
```

Нужны **оба** значения: `enabled` включает провайдера, адрес говорит, куда ходить
(пустой адрес оставляет цепочку как есть). Порядок провайдеров в контейнере можно
зафиксировать явно: `PKH_ANTIBOT_PROVIDERS=curl-cffi,flaresolverr,direct`.

Офлайн-тесты (`test/antibot-flaresolverr.test.ts`) поднимают фейковый сервис на
`node:http` и Docker не требуют.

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
- **Веб-панель** — обзор, аналитика, сделки, очередь, аудит и журналы. Обновление данных — по кнопке: список и фокус не сбрасываются во время чтения.
- **Управление (`/admin`)** — настройки, плагины, правила выдачи, чёрный список и очередь повторов. Изменения обновляют только нужный раздел; опасные действия запрашивают подтверждение. Сохраняются CSRF-защита и строгий CSP (`nonce` + Trusted Types).
- **Telegram `/wizard` + `@grammyjs/transformer-throttler`** — пошаговый мастер настройки прямо в Telegram-чате + защита от flood-лимитов API.
- **CLI на `citty` (`config validate`, `config diff`, `backup create/restore`)**:
  ```bash
  pnpm pkh config validate --json
  pnpm pkh config diff --profile prod
  pnpm pkh backup create [--include-credentials]
  pnpm pkh backup restore --from ./backups/pkh-backup-....pkhbackup.gz
  ```
- **Cron-планировщик (`ctx.scheduler` на `croner`)**, **hot-reload конфига (`ConfigWatcher`)** и **структурные JSON-логи (`pino`, `logs.format: json` / `PKH_LOG_FORMAT=json`)** с автоматическим редактированием секретов.
- **Docker & Compose** — multi-stage [Dockerfile](./Dockerfile) (`node:22-bookworm-slim` + python/curl_cffi для sidecar, non-root, `HEALTHCHECK` на `/healthz` при включённой веб-панели) и [docker-compose.yml](./docker-compose.yml) с обязательным `PKH_WEB_TOKEN` и профилем `flaresolverr`:
  ```bash
  printf 'PKH_WEB_TOKEN=%s\n' "$(openssl rand -hex 24)" > .env   # один раз
  docker compose up -d --build
  # панель: http://127.0.0.1:8787 (логин по токену)
  # с внешним решателем: docker compose --profile flaresolverr up -d --build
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

# python-sidecar pokshield (офлайн, fake upstream) — запускать из каталога v2/:
../venv/bin/python -m unittest discover -s tools/pokshield/tests
```

GitHub Actions (`.github/workflows/ci.yml`) гоняет две независимые джобы:

- `verify` — холодный `build`, `lint`, `typecheck`, весь набор Vitest с coverage, аудит
  зависимостей и CLI smoke-тесты на **Node 22.13** (фактический минимум: до 22.13
  `node:sqlite` требует `--experimental-sqlite`) и **Node 24**;
- `sidecar` — python **3.10** и **3.12**: ставит `curl_cffi` из
  `tools/pokshield/requirements.txt` и прогоняет офлайн-тесты sidecar
  (`python -m unittest discover -s tools/pokshield/tests`), не требуя сети и Docker.

Релизный workflow (`.github/workflows/release.yml`) по тегу `v*` собирает архив
(включая `tools/` с sidecar и `.dockerignore`, без `*.tsbuildinfo`) и `SHA256SUMS.txt`.
Для pre-commit хуков настроен `simple-git-hooks` (`pnpm lint && pnpm typecheck`).

## Лицензия

MIT — см. [LICENSE](./LICENSE).
