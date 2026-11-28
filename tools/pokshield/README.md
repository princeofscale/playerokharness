# pokshield — локальный HTTP-sidecar с отпечатком браузера

Автономный python-пакет: выполняет HTTP-запросы через `curl_cffi` с TLS/HTTP2-отпечатком
реального браузера и отдаёт результат по JSON-протоколу на `127.0.0.1`.

**Зачем.** Node 24 `fetch` (undici) на запрос к `https://playerok.com/graphql` получает
`403` от DDoS-Guard (JS-challenge), а `curl_cffi` с `impersonate="chrome"` — `200` и
`{"data":{"viewer":null}}`. Пакет превращает этот обход в локальный сервис для TypeScript-моста.

**Чего здесь нет.** Бизнес-логики PlayerOK: Node остаётся единственным владельцем логики,
python — только транспорт.

## Требования

- Python >= 3.10 (проверено на 3.12.13 из `<repo>/venv`)
- `curl_cffi >= 0.13.0, < 0.14` (`requirements.txt`), других зависимостей нет
- sidecar слушает и принимает только loopback

## Установка

```bash
cd v2/tools/pokshield
<repo>/venv/bin/python -m pip install -r requirements.txt
<repo>/venv/bin/python -m pokshield --check
```

`--check` печатает JSON и выходит с кодом `0` (всё готово) или `1`:

```json
{"ok": true, "python": "3.12.13", "curl_cffi": "0.13.0", "profiles": ["chrome", "chrome124", "chrome120", "safari"]}
```

- `curl_cffi: null` — пакет не установлен, ставьте `requirements.txt`;
- `profiles` — профили impersonate, которые реально поддерживает установленный curl_cffi;
- `--check --impersonate <профиль>` дополнительно проверяет наличие конкретного профиля.

## Запуск

```bash
export PKSHIELD_TOKEN="$(openssl rand -hex 24)"
cd v2/tools/pokshield
<repo>/venv/bin/python -m pokshield --port 8790
```

Без `PKSHIELD_TOKEN` sidecar всё равно стартует (команда запуска не требует токена),
но работает **fail-closed**: `/healthz` доступен, а все `/v1/*` отвечают `401`, в лог
пишется предупреждение. Для реальной работы токен нужен на обеих сторонах.

В stdout печатается одна готовая строка (удобно для process-manager'а, если порт выбирает система):

```json
{"ready": true, "service": "pokshield", "version": "1.0.0", "host": "127.0.0.1", "port": 8790}
```

Логи идут в stderr. По `SIGTERM`/`SIGINT` сервер штатно останавливается (код выхода `0`).

| Флаг | По умолчанию | Назначение |
| --- | --- | --- |
| `--port N` | — (обязателен) | порт HTTP-сервера; `0` — выбрать свободный |
| `--host` | `127.0.0.1` | адрес прослушивания, только loopback |
| `--impersonate` | `chrome` | стартовый профиль ротации |
| `--proxy` | нет | прокси для upstream, например `http://127.0.0.1:8080` |
| `--timeout` | `30` | таймаут upstream-запроса, секунд |
| `--log-level` | `info` | `debug`/`info`/`warning`/`error`/`critical` |
| `--check` | — | проверить зависимости и выйти |

## Протокол

### `GET /healthz` — без токена

```json
{
  "ok": true,
  "service": "pokshield",
  "version": "1.0.0",
  "python": "3.12.13",
  "curl_cffi": "0.13.0",
  "impersonate": "chrome124",
  "profiles": ["chrome", "chrome124", "chrome120", "safari"],
  "requests": 42,
  "challenges": 1,
  "lastError": null
}
```

| Поле | Смысл |
| --- | --- |
| `impersonate` | профиль, который сейчас используется первым (последний успешный) |
| `profiles` | доступные профили ротации в порядке приоритета |
| `requests` | сколько запросов обслужено |
| `challenges` | сколько раз встретилась антибот-проверка (по попыткам) |
| `lastError` | текст последней ошибки upstream или `null` |

### `POST /v1/request` — требует `x-pokshield-token`

Запрос:

```json
{
  "method": "POST",
  "url": "https://playerok.com/graphql",
  "headers": {"content-type": "application/json", "accept": "application/json"},
  "bodyText": "{\"operationName\":\"viewer\",\"query\":\"query viewer { viewer { id username } }\",\"variables\":{}}",
  "timeoutMs": 30000,
  "impersonate": "chrome124",
  "cookies": ["token=...", "__ddg8_=..."]
}
```

`bodyText` (UTF-8) и `bodyBase64` взаимоисключающие; `bodyBase64` нужен для бинарных тел.
Ответ:

```json
{
  "status": 200,
  "headers": {"content-type": "application/json; charset=utf-8", "server": "ddos-guard"},
  "bodyText": "{\"data\":{\"viewer\":null}}\n",
  "bodyBase64": "eyJkYXRhIjp7InZpZXdlciI6bnVsbH19Cg==",
  "challenge": false,
  "impersonate": "chrome124",
  "elapsedMs": 412.7,
  "cookies": {
    "header": "__ddg1_=...; auid=...; token=...",
    "map": {"__ddg1_": "...", "auid": "...", "token": "..."},
    "updated": ["__ddg1_", "auid", "auth_forced_logout"]
  }
}
```

- `headers` — имена в нижнем регистре, повторы склеены через `", "`;
- `bodyText` есть только если тело — валидный UTF-8, `bodyBase64` есть всегда;
- `challengeKind` (`ddos-guard` | `cloudflare` | `unknown`) присутствует только при `challenge: true`;
- `impersonate` — профиль, которым ответ был фактически получен;
- `cookies.updated` — имена, значение или наличие которых изменилось после запроса
  (новые `cf_clearance`/`__ddg*` и удалённые cookie).

### Ошибки

`{"error": {"code": "...", "message": "..."}}` — сообщения на русском.

| HTTP | code | Причина |
| --- | --- | --- |
| 400 | `bad_request`, `bad_json`, `bad_url`, `bad_method`, `bad_headers`, `bad_body`, `ambiguous_body`, `bad_timeout`, `bad_impersonate`, `bad_cookies` | клиент нарушил протокол |
| 401 | `unauthorized` | нет/неверный `x-pokshield-token` или на sidecar не задан `PKSHIELD_TOKEN` |
| 404/405 | `not_found`, `method_not_allowed` | неизвестный маршрут или метод |
| 413 | `body_too_large` | тело запроса больше 25 MiB |
| 500 | `internal_error` | сбой sidecar (подробности в логе) |
| 502 | `upstream_unavailable`, `tls_error`, `upstream_error`, `response_too_large` | upstream недоступен, TLS, ответ больше 25 MiB |
| 503 | `busy` | не дождались слота (8 одновременных запросов) |
| 504 | `upstream_timeout` | истёк `timeoutMs` или `--timeout` |

### Лимиты

тело запроса и ответа — 25 MiB; до 100 заголовков; `timeoutMs` до 300 000; до 200 cookies
по 8 КиБ; 8 одновременных upstream-запросов; клиенты — только loopback.

## Ротация профилей и детект проверок

Порядок ротации: `chrome → chrome124 → chrome120 → safari`. **`chrome131` не используется:**
DDoS-Guard PlayerOK отвечает на него `403` (замер 2026-11-25). `chrome` тоже может попасть
под проверку — тогда sidecar сам переходит на следующий профиль.

- при `challenge` делается следующая попытка, максимум **3**;
- победитель запоминается и первым используется в следующих запросах (видно в `/healthz`);
- все три попытки упёрлись в проверку — клиент получает последний ответ как есть
  (`challenge: true`, `challengeKind`), а состояние «победителя» не меняется;
- `impersonate` в запросе задаёт стартовый профиль для этой попытки, дальше ротация идёт
  по общему кругу. Явно задавать `chrome131`/`chrome133a` не рекомендуется: DDoS-Guard
  PlayerOK отвечает на них `403` (в стандартной ротации их нет).

Детект (`challenge.py`): маркеры в теле ответа — DDoS-Guard (`DDoS-Guard`,
`/.well-known/ddos-guard/`, `ddos-guard`), Cloudflare (`Just a moment...`,
`window._cf_chl_opt`, `cf-browser-verification`, `Enable JavaScript and cookies to continue`,
`Checking your browser before accessing`), общий `Checking your browser` → `unknown`;
плюс HTML-страница вместо тела API при статусах `403/429/503` → `unknown`.

Два важных правила, проверенных живыми замерами:

1. **`server: ddos-guard` не считается проверкой** — DDoS-Guard работает обратным прокси
   и ставит этот заголовок в том числе на успешные `200`.
2. **JSON-тело не сканируется на маркеры** — иначе упоминание вендора в данных API
   включало бы ротацию; JSON-ответ признаётся проверкой только по заголовку
   `cf-mitigated: challenge`.

## Диагностика

1. `python -m pokshield --check` — зависимости и профили.
2. `GET /healthz` — `requests`, `challenges`, `lastError`, текущий профиль.
3. `--log-level debug` — каждый запрос, каждая попытка ротации, создание сессий.

| Симптом | Что проверить |
| --- | --- |
| `401 unauthorized` | `PKSHIELD_TOKEN` в окружении sidecar задан и совпадает с заголовком `x-pokshield-token` |
| `challenge: true` после трёх попыток | все профили заблокированы: обновите cookies (`__ddg*`), смените IP или `--proxy` |
| `502 upstream_unavailable` | нет сети/DNS/прокси; проверьте `curl` на тот же URL |
| `504 upstream_timeout` | увеличьте `--timeout` или `timeoutMs` |
| `413 body_too_large` | тело больше 25 MiB — уменьшите запрос |
| `OSError: address already in use` | занят `--port`; используйте `--port 0` |
| `curl_cffi: null` в `--check` | `pip install -r requirements.txt` в тот же интерпретатор |
| `server: ddos-guard` на `200` | норма, это прокси-заголовок |

## Тесты

```bash
cd v2/tools/pokshield
<repo>/venv/bin/python -m unittest discover -s tests -v
```

Покрыто без внешней сети (fake-upstream на `127.0.0.1`): классификатор проверок, cookie-мост,
валидация протокола, ротация, CLI (`--check`, отказы запуска) и e2e самого сервера —
`/healthz`, авторизация, проброс заголовков и тела, cookie-sync, ротация со «залипанием»
профиля, лимиты и ошибки upstream.

## Ограничения и безопасность

- принимаются только loopback-клиенты, `/v1/*` закрыты токеном; токен и тела запросов не логируются;
- сессия curl_cffi одна на пару (профиль, прокси), cookie-банка у неё общая: не используйте
  один sidecar одновременно для разных аккаунтов с разными cookies и не полагайтесь на
  `cookies.updated` при параллельных запросах к одному профилю;
- sidecar **не решает** JS-challenge, а проходит антибот за счёт настоящего отпечатка браузера;
  при жёстком бане нужен свежий IP или `--proxy`;
- IPv6 (`--host ::1`) не поддерживается;
- TLS проверяется (`verify=True`), отключать проверку нельзя — это осознанно.

## Интеграция с TS-мостом

1. Процесс: `spawn(python, ["-m", "pokshield", "--port", "0"], {cwd: tools/pokshield, env: {...PKSHIELD_TOKEN}})`.
2. Порт: прочитать ready-строку из stdout (или задать `--port` самому).
3. Проверка: `GET /healthz` до `ok: true`.
4. Запросы: `POST /v1/request` с `x-pokshield-token`.
5. Cookie-sync: `cookies.header` — актуальный `Cookie` для конфига, `cookies.updated` — повод
   перезаписать сохранённые cookies (`cf_clearance`, `__ddg*`).
6. Остановка: `SIGTERM`, дождаться выхода (`0`).
