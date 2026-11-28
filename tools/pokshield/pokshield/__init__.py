"""pokshield — локальный HTTP-sidecar с TLS/HTTP2-отпечатком браузера.

Пакет выполняет HTTP-запросы через curl_cffi (impersonate) и отдаёт результат
по JSON-протоколу на loopback. Бизнес-логики PlayerOK здесь нет: Node остаётся
единственным владельцем логики, python — только транспорт с отпечатком Chrome.

Запуск: python -m pokshield --port <N>
Проверка окружения: python -m pokshield --check
"""

from __future__ import annotations

__version__ = "1.0.0"

#: Имя сервиса в /healthz.
SERVICE_NAME = "pokshield"

#: Базовый порядок ротации (исторический минимум Chrome + Safari). Остаётся
#: точкой отсчёта для тестов и фолбэком, если установленный curl_cffi не знает
#: ни одного профиля. chrome131 и прочие 13x сюда намеренно не входят:
#: DDoS-Guard PlayerOK отвечает на них 403 (замерено 2026-11-25).
DEFAULT_PROFILES: tuple[str, ...] = ("chrome", "chrome124", "chrome120", "safari")

#: Курируемый список профилей для отбора при старте: Chrome-семейство (лучший
#: замеренный отпечаток для DDoS-Guard PlayerOK), затем Safari и Firefox.
#: Фактический список — только те, что поддерживает установленный curl_cffi
#: (upstream.supported_profiles()): на старой версии пакета он укорачивается сам.
CURATED_PROFILES: tuple[str, ...] = (*DEFAULT_PROFILES, "firefox")

#: Стартовый профиль ротации.
DEFAULT_IMPERSONATE = DEFAULT_PROFILES[0]

#: Главная страница PlayerOK: её прогревает /v1/warmup, если клиент не передал url.
WARMUP_URL = "https://playerok.com/"

#: Максимум попыток при обнаружении антибот-проверки.
MAX_ATTEMPTS = 3

#: Предельный размер тела запроса и ответа — 25 MiB.
MAX_BODY_BYTES = 25 * 1024 * 1024

#: Сколько запросов sidecar выполняет одновременно.
MAX_CONCURRENT = 8

#: Заголовок с токеном и переменная окружения, из которой он берётся.
TOKEN_HEADER = "x-pokshield-token"
TOKEN_ENV = "PKSHIELD_TOKEN"

#: Таймаут upstream-запроса по умолчанию, секунд.
DEFAULT_TIMEOUT = 30.0
