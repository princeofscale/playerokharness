"""Мост между cookies клиента и cookie-банкой curl_cffi.

Клиент присылает cookies строками `имя=значение`; sidecar применяет их к сессии
curl_cffi на хост запроса, а после ответа выгружает актуальное состояние банки:
заголовок Cookie, словарь и список изменившихся имён (важно для `cf_clearance`
и `__ddg*`, которые DDoS-Guard выдаёт в ответ на проверку).
"""

from __future__ import annotations

import re
import threading
from dataclasses import dataclass
from typing import TYPE_CHECKING, Iterable, Mapping

if TYPE_CHECKING:
    from curl_cffi import Session as CurlSession

#: Максимум cookies, принимаемых от клиента в одном запросе.
MAX_COOKIES = 200

#: Максимум символов в одной паре `имя=значение`.
MAX_COOKIE_LENGTH = 8192

#: Имя cookie по RFC 6265 — token.
_COOKIE_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")


@dataclass(frozen=True, slots=True)
class CookieState:
    """Актуальное состояние cookie-банки после запроса."""

    header: str
    map: dict[str, str]
    updated: list[str]


def parse_cookie_items(items: Iterable[str]) -> list[tuple[str, str]]:
    """
    Разбирает элементы поля `cookies` в пары `имя=значение`.

    Элемент может быть одной парой или целым заголовком `Cookie`; лишние
    атрибуты (`Path`, `Domain`) на входе не ожидаются, но не ломают разбор.

    :param items: Строки cookies от клиента.
    :type items: `Iterable[str]`

    :return: Уникальные пары `имя=значение`.
    :rtype: `list[tuple[str, str]]`
    """
    pairs: list[tuple[str, str]] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, str):
            continue
        for chunk in item.split(";"):
            name, separator, value = chunk.partition("=")
            name = name.strip()
            if not separator or not name or name in seen:
                continue
            if len(name) + len(value) > MAX_COOKIE_LENGTH:
                continue
            if not _COOKIE_NAME_RE.match(name):
                continue
            value = value.strip()
            if len(value) >= 2 and value.startswith('"') and value.endswith('"'):
                value = value[1:-1]
            seen.add(name)
            pairs.append((name, value))
            if len(pairs) >= MAX_COOKIES:
                return pairs
    return pairs


def cookie_matches_host(domain: str, host: str) -> bool:
    """
    Подходит ли cookie с таким доменом для запроса на `host`.

    :param domain: Домен cookie (может начинаться с точки).
    :type domain: `str`

    :param host: Хост запроса.
    :type host: `str`

    :return: `True`, если cookie относится к этому хосту.
    :rtype: `bool`
    """
    normalized_host = (host or "").strip().lower()
    if not normalized_host:
        return False
    normalized_domain = (domain or "").strip().lower().lstrip(".")
    if not normalized_domain:
        # Cookie без домена считается выданной текущему хосту.
        return True
    return normalized_host == normalized_domain or normalized_host.endswith("." + normalized_domain)


def _jar_cookies(jar: object) -> list[object]:
    """Возвращает копию списка cookie из банки под её собственным замком."""
    lock = getattr(jar, "_cookies_lock", None)
    if lock is None:
        return list(jar)  # type: ignore[arg-type]
    with lock:
        return list(jar)  # type: ignore[arg-type]


class CookieBridge:
    """Потокобезопасный мост между cookies клиента и банкой curl_cffi."""

    def __init__(self) -> None:
        self._lock = threading.Lock()

    def apply(self, session: "CurlSession", host: str, items: Iterable[str]) -> None:
        """
        Применяет cookies клиента к сессии, привязывая их к хосту запроса.

        :param session: Сессия curl_cffi.
        :type session: `curl_cffi.Session`

        :param host: Хост запроса, к которому привязываются cookies.
        :type host: `str`

        :param items: Строки cookies от клиента.
        :type items: `Iterable[str]`
        """
        pairs = parse_cookie_items(items)
        if not pairs:
            return
        with self._lock:
            for name, value in pairs:
                session.cookies.set(name, value, domain=host, path="/")

    def snapshot(self, session: "CurlSession", host: str) -> dict[str, str]:
        """
        Снимает срез cookies сессии для хоста запроса.

        :param session: Сессия curl_cffi.
        :type session: `curl_cffi.Session`

        :param host: Хост запроса.
        :type host: `str`

        :return: Словарь `имя -> значение` (точный домен приоритетнее wildcard-домена).
        :rtype: `dict[str, str]`
        """
        exact: dict[str, str] = {}
        wildcard: dict[str, str] = {}
        for cookie in _jar_cookies(session.cookies.jar):
            domain = getattr(cookie, "domain", "") or ""
            if not cookie_matches_host(domain, host):
                continue
            name = getattr(cookie, "name", "")
            value = getattr(cookie, "value", "")
            if domain.strip().lower().lstrip(".") == host.strip().lower():
                exact[name] = value
            else:
                wildcard[name] = value
        merged = dict(wildcard)
        merged.update(exact)
        return merged

    def collect(self, session: "CurlSession", host: str, before: Mapping[str, str]) -> CookieState:
        """
        Собирает состояние cookie-банки после запроса.

        :param session: Сессия curl_cffi.
        :type session: `curl_cffi.Session`

        :param host: Хост запроса.
        :type host: `str`

        :param before: Срез cookies до запроса (после применения входных cookies).
        :type before: `Mapping[str, str]`

        :return: Заголовок Cookie, словарь и отсортированный список изменившихся имён.
        :rtype: `CookieState`
        """
        current = self.snapshot(session, host)
        names = sorted(current)
        header = "; ".join(f"{name}={current[name]}" for name in names)
        updated = sorted(name for name in set(before) | set(current) if before.get(name) != current.get(name))
        return CookieState(header=header, map=current, updated=updated)
