"""Валидация и нормализация JSON-протокола sidecar."""

from __future__ import annotations

import base64
import binascii
import ipaddress
import json
import os
import re
from dataclasses import dataclass
from typing import Any, Iterable, Mapping
from urllib.parse import urlsplit

from . import MAX_BODY_BYTES, WARMUP_URL

#: Методы, которые sidecar готов проксировать.
ALLOWED_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})

#: Разрешённые хосты по умолчанию (строгий allow-list против SSRF).
DEFAULT_ALLOWED_HOST_PATTERNS: tuple[str, ...] = ("playerok.com", ".playerok.com")
ALLOWED_HOSTS_ENV = "PKSHIELD_ALLOWED_HOSTS"

#: Ограничения на заголовки запроса.
MAX_HEADER_COUNT = 100
MAX_HEADER_LENGTH = 16384

#: Ограничение на timeoutMs (5 минут).
MAX_TIMEOUT_MS = 300_000

#: Ограничения на входные cookies.
MAX_COOKIE_ITEMS = 200
MAX_COOKIE_ITEM_LENGTH = 8192

_PROFILE_RE = re.compile(r"^[a-z0-9_]{2,32}$")


class ProtocolError(Exception):
    """Ошибка валидации запроса к sidecar."""

    def __init__(self, message: str, *, code: str = "bad_request", status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status


@dataclass(frozen=True, slots=True)
class RequestSpec:
    """Проверенное и нормализованное описание запроса от клиента."""

    method: str
    url: str
    headers: dict[str, str]
    body: bytes | None
    timeout_s: float
    impersonate: str | None
    cookies: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class WarmupSpec:
    """Проверенный запрос прогрева главной страницы (POST /v1/warmup)."""

    url: str
    timeout_s: float
    impersonate: str | None
    cookies: tuple[str, ...]


def _parse_headers(raw: Any) -> dict[str, str]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ProtocolError("поле headers должно быть объектом", code="bad_headers")
    if len(raw) > MAX_HEADER_COUNT:
        raise ProtocolError(f"слишком много заголовков: {len(raw)} (максимум {MAX_HEADER_COUNT})", code="bad_headers")
    headers: dict[str, str] = {}
    for name, value in raw.items():
        if not isinstance(name, str) or not isinstance(value, str):
            raise ProtocolError("имена и значения заголовков должны быть строками", code="bad_headers")
        if not name.strip():
            raise ProtocolError("пустое имя заголовка", code="bad_headers")
        if "\r" in name or "\n" in name or "\r" in value or "\n" in value:
            raise ProtocolError(f"недопустимые символы перевода строки в заголовке {name!r}", code="bad_headers")
        if len(name) + len(value) > MAX_HEADER_LENGTH:
            raise ProtocolError(f"заголовок {name!r} слишком длинный", code="bad_headers")
        headers[name] = value
    return headers


def _parse_body(payload: Mapping[str, Any], max_body_bytes: int) -> bytes | None:
    body_text = payload.get("bodyText")
    body_base64 = payload.get("bodyBase64")
    if body_text is not None and body_base64 is not None:
        raise ProtocolError("нельзя передавать одновременно bodyText и bodyBase64", code="ambiguous_body")
    body: bytes | None = None
    if body_text is not None:
        if not isinstance(body_text, str):
            raise ProtocolError("поле bodyText должно быть строкой", code="bad_body")
        body = body_text.encode("utf-8")
    elif body_base64 is not None:
        if not isinstance(body_base64, str):
            raise ProtocolError("поле bodyBase64 должно быть строкой", code="bad_body")
        compact = "".join(body_base64.split())
        try:
            body = base64.b64decode(compact, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ProtocolError(f"bodyBase64 не является корректным base64: {exc}", code="bad_body") from exc
    if body is not None and len(body) > max_body_bytes:
        raise ProtocolError(
            f"тело запроса больше {max_body_bytes} байт (получено {len(body)})",
            code="body_too_large",
            status=413,
        )
    return body


def _parse_timeout(payload: Mapping[str, Any], default_timeout: float) -> float:
    raw = payload.get("timeoutMs")
    if raw is None:
        return float(default_timeout)
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ProtocolError("поле timeoutMs должно быть числом", code="bad_timeout")
    if raw <= 0:
        raise ProtocolError("поле timeoutMs должно быть больше нуля", code="bad_timeout")
    if raw > MAX_TIMEOUT_MS:
        raise ProtocolError(f"поле timeoutMs больше {MAX_TIMEOUT_MS} мс", code="bad_timeout")
    return float(raw) / 1000.0


def _parse_impersonate(payload: Mapping[str, Any]) -> str | None:
    raw = payload.get("impersonate")
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ProtocolError("поле impersonate должно быть строкой", code="bad_impersonate")
    value = raw.strip()
    if not _PROFILE_RE.match(value):
        raise ProtocolError("поле impersonate должно состоять из строчных латинских букв, цифр и _", code="bad_impersonate")
    return value


def _parse_cookies(payload: Mapping[str, Any]) -> tuple[str, ...]:
    raw = payload.get("cookies")
    if raw is None:
        return ()
    if not isinstance(raw, list):
        raise ProtocolError("поле cookies должно быть массивом строк", code="bad_cookies")
    if len(raw) > MAX_COOKIE_ITEMS:
        raise ProtocolError(f"слишком много cookies: {len(raw)} (максимум {MAX_COOKIE_ITEMS})", code="bad_cookies")
    cookies: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            raise ProtocolError("поле cookies должно быть массивом строк", code="bad_cookies")
        if len(item) > MAX_COOKIE_ITEM_LENGTH:
            raise ProtocolError("одна из cookies длиннее допустимого", code="bad_cookies")
        cookies.append(item)
    return tuple(cookies)


def resolve_allowed_hosts() -> tuple[str, ...]:
    """Читает allow-list хостов из PKSHIELD_ALLOWED_HOSTS или возвращает DEFAULT_ALLOWED_HOST_PATTERNS."""
    raw = os.environ.get(ALLOWED_HOSTS_ENV, "").strip()
    if not raw:
        return DEFAULT_ALLOWED_HOST_PATTERNS
    items = tuple(part.strip().lower() for part in raw.split(",") if part.strip())
    return items or DEFAULT_ALLOWED_HOST_PATTERNS


def _is_private_or_reserved_ip(host: str) -> bool:
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        return False
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def _host_matches_allowlist(host: str, patterns: tuple[str, ...]) -> bool:
    normalized = host.lower().rstrip(".")
    for pattern in patterns:
        pat = pattern.lower().rstrip(".")
        if not pat:
            continue
        if pat.startswith("."):
            suffix = pat[1:]
            if normalized == suffix or normalized.endswith(pat):
                return True
        elif normalized == pat:
            return True
    return False


def validate_target_url(
    raw: Any,
    *,
    allowed_hosts: tuple[str, ...] | None = None,
    code_on_forbidden: str = "forbidden_target",
    status_on_forbidden: int = 403,
) -> str:
    """Проверяет URL на допустимую схему, не-пустой хост и соответствие SSRF allow-list."""
    if not isinstance(raw, str) or not raw.strip():
        raise ProtocolError("поле url обязательно", code="bad_url")
    url = raw.strip()
    if any(char in url for char in ("\r", "\n", "\x00")):
        raise ProtocolError("url содержит недопустимые символы", code="bad_url")
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError as exc:
        raise ProtocolError(f"не удалось разобрать url: {exc}", code="bad_url") from exc
    if parts.scheme.lower() not in ("http", "https"):
        raise ProtocolError("url должен начинаться с http:// или https://", code="bad_url")
    if not host:
        raise ProtocolError("в url отсутствует хост", code="bad_url")

    patterns = allowed_hosts if allowed_hosts is not None else resolve_allowed_hosts()
    host_lower = host.lower().rstrip(".")
    if not _host_matches_allowlist(host_lower, patterns):
        if _is_private_or_reserved_ip(host_lower):
            raise ProtocolError(
                f"целевой адрес {host_lower} запрещён политикой SSRF",
                code=code_on_forbidden,
                status=status_on_forbidden,
            )
        raise ProtocolError(
            f"целевой хост {host_lower} не входит в allow-list",
            code=code_on_forbidden,
            status=status_on_forbidden,
        )
    if _is_private_or_reserved_ip(host_lower) and host_lower not in {p.lstrip(".").lower() for p in patterns}:
        raise ProtocolError(
            f"целевой IP {host_lower} запрещён политикой SSRF",
            code=code_on_forbidden,
            status=status_on_forbidden,
        )
    return url


def _parse_url(raw: Any, *, allowed_hosts: tuple[str, ...] | None = None) -> str:
    return validate_target_url(raw, allowed_hosts=allowed_hosts)


def parse_request_payload(
    payload: Any,
    *,
    default_timeout: float = 30.0,
    max_body_bytes: int = MAX_BODY_BYTES,
) -> RequestSpec:
    """
    Проверяет JSON-тело POST /v1/request и превращает его в `RequestSpec`.

    :param payload: Разобранный JSON-объект запроса.
    :type payload: `Any`

    :param default_timeout: Таймаут upstream-запроса, если timeoutMs не задан, секунд.
    :type default_timeout: `float`

    :param max_body_bytes: Предельный размер тела запроса в байтах.
    :type max_body_bytes: `int`

    :raises ProtocolError: если запрос не соответствует протоколу.
    :return: Нормализованное описание запроса.
    :rtype: `RequestSpec`
    """
    if not isinstance(payload, dict):
        raise ProtocolError("тело запроса должно быть JSON-объектом")

    raw_method = payload.get("method", "GET")
    if not isinstance(raw_method, str):
        raise ProtocolError("поле method должно быть строкой", code="bad_method")
    method = raw_method.strip().upper()
    if method not in ALLOWED_METHODS:
        raise ProtocolError(f"метод {method!r} не поддерживается", code="bad_method")

    return RequestSpec(
        method=method,
        url=_parse_url(payload.get("url")),
        headers=_parse_headers(payload.get("headers")),
        body=_parse_body(payload, max_body_bytes),
        timeout_s=_parse_timeout(payload, default_timeout),
        impersonate=_parse_impersonate(payload),
        cookies=_parse_cookies(payload),
    )


def parse_warmup_payload(payload: Any, *, default_timeout: float = 30.0) -> WarmupSpec:
    """
    Проверяет JSON-тело POST /v1/warmup и превращает его в `WarmupSpec`.

    Тело необязательно: пустой объект означает «прогрей главную playerok.com».

    :param payload: Разобранный JSON-объект запроса (`{}`, если тела не было).
    :type payload: `Any`

    :param default_timeout: Таймаут upstream-запроса, если timeoutMs не задан, секунд.
    :type default_timeout: `float`

    :raises ProtocolError: если запрос не соответствует протоколу.
    :return: Нормализованное описание прогрева.
    :rtype: `WarmupSpec`
    """
    if payload is None:
        payload = {}
    if not isinstance(payload, dict):
        raise ProtocolError("тело запроса должно быть JSON-объектом")
    raw_url = payload.get("url")
    url = WARMUP_URL if raw_url is None else _parse_url(raw_url)
    return WarmupSpec(
        url=url,
        timeout_s=_parse_timeout(payload, default_timeout),
        impersonate=_parse_impersonate(payload),
        cookies=_parse_cookies(payload),
    )


def encode_body(body: bytes) -> dict[str, str]:
    """
    Готовит поля тела для ответа: `bodyText` (если UTF-8) и всегда `bodyBase64`.

    :param body: Тело ответа.
    :type body: `bytes`

    :return: Словарь с полями bodyText/bodyBase64.
    :rtype: `dict[str, str]`
    """
    encoded: dict[str, str] = {}
    try:
        encoded["bodyText"] = body.decode("utf-8")
    except UnicodeDecodeError:
        # Бинарное тело отдаём только в base64.
        pass
    encoded["bodyBase64"] = base64.b64encode(body).decode("ascii")
    return encoded


def lowercase_headers(items: Iterable[tuple[str, str]]) -> dict[str, str]:
    """
    Собирает заголовки ответа в словарь с именами в нижнем регистре.

    Повторяющиеся заголовки склеиваются через `", "` (для `set-cookie` это
    информативно, но клиент должен пользоваться cookie-банкой из ответа).

    :param items: Пары имя/значение в порядке получения.
    :type items: `Iterable[tuple[str, str]]`

    :return: Заголовки с именами в нижнем регистре.
    :rtype: `dict[str, str]`
    """
    result: dict[str, str] = {}
    for name, value in items:
        if name is None:
            continue
        key = str(name).lower()
        text = "" if value is None else str(value)
        if key in result:
            result[key] = f"{result[key]}, {text}"
        else:
            result[key] = text
    return result


def describe_target(url: str) -> str:
    """
    Безопасное для логов описание URL: схема, хост и путь без query-строки.

    :param url: Полный URL запроса.
    :type url: `str`

    :return: URL без параметров запроса.
    :rtype: `str`
    """
    try:
        parts = urlsplit(url)
    except ValueError:
        return "<некорректный url>"
    return f"{parts.scheme}://{parts.netloc}{parts.path or '/'}"


def json_dumps(value: Any) -> str:
    """Сериализует значение в компактный JSON с UTF-8 без escape-последовательностей."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)
