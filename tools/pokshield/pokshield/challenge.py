"""Классификация антибот-проверок в ответах upstream.

Проверка (challenge) — это HTML-страница защиты вместо ожидаемого тела API.
Важно: DDoS-Guard ставит заголовок `server: ddos-guard` и на успешные ответы
(он работает обратным прокси), поэтому заголовок `server` признаком проверки
не является — детект строится на разметке страницы и на специфичных для
challenge заголовках Cloudflare.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Mapping, Sequence

#: Маркеры DDoS-Guard в теле ответа (сравнение регистронезависимое).
DDOS_GUARD_MARKERS: tuple[str, ...] = (
    "DDoS-Guard",
    "/.well-known/ddos-guard/",
    "ddos-guard",
)

#: Маркеры Cloudflare в теле ответа.
CLOUDFLARE_MARKERS: tuple[str, ...] = (
    "Just a moment...",
    "window._cf_chl_opt",
    "cf-browser-verification",
    "Enable JavaScript and cookies to continue",
    "Checking your browser before accessing",
)

#: Общие маркеры проверки, по которым вендора не определить.
GENERIC_MARKERS: tuple[str, ...] = ("Checking your browser",)

#: Статусы, при которых HTML-страница вместо тела API считается проверкой.
HTML_CHALLENGE_STATUSES: tuple[int, ...] = (403, 429, 503)

#: Сколько первых байт тела просматривать в поисках маркеров.
MARKER_SCAN_LIMIT = 256 * 1024

#: Заголовки, которые сами по себе означают проверку Cloudflare.
CLOUDFLARE_CHALLENGE_HEADERS: tuple[tuple[str, str], ...] = (("cf-mitigated", "challenge"),)


@dataclass(frozen=True, slots=True)
class ChallengeResult:
    """Результат классификации ответа upstream."""

    detected: bool
    kind: str | None = None
    reason: str | None = None


def _find_marker(text: str, markers: Sequence[str]) -> str | None:
    """Ищет первый маркер в тексте без учёта регистра."""
    haystack = text.lower()
    for marker in markers:
        if marker.lower() in haystack:
            return marker
    return None


def _looks_like_html(text: str) -> bool:
    """Похоже ли тело на HTML-документ, а не на JSON/текст API."""
    stripped = text.lstrip("\ufeff \t\r\n").lower()
    if not stripped:
        return False
    if stripped.startswith("<!doctype html") or stripped.startswith("<html"):
        return True
    return stripped.startswith("<") and ("<head" in stripped or "<body" in stripped)


def classify_challenge(
    *,
    status: int,
    headers: Mapping[str, str],
    body: bytes,
    content_type: str | None = None,
) -> ChallengeResult:
    """
    Определяет, вернул ли upstream антибот-проверку.

    :param status: HTTP-статус ответа.
    :type status: `int`

    :param headers: Заголовки ответа с приведёнными к нижнему регистру именами.
    :type headers: `Mapping[str, str]`

    :param body: Тело ответа в байтах.
    :type body: `bytes`

    :param content_type: Значение заголовка content-type, если известно.
    :type content_type: `str` or `None`

    :return: Признак проверки, её вид (`ddos-guard`/`cloudflare`/`unknown`) и причина.
    :rtype: `ChallengeResult`
    """
    for header_name, header_value in CLOUDFLARE_CHALLENGE_HEADERS:
        if (headers.get(header_name) or "").strip().lower() == header_value:
            return ChallengeResult(True, "cloudflare", f"заголовок {header_name}: {header_value}")

    content_type = (content_type or headers.get("content-type") or "").lower()
    text = body[:MARKER_SCAN_LIMIT].decode("utf-8", errors="replace") if body else ""

    # Маркеры ищем только вне JSON: JSON-ответ API может упоминать вендора
    # в данных, и это не должно включать ротацию профилей.
    is_json = "json" in content_type
    if text and not is_json:
        marker = _find_marker(text, DDOS_GUARD_MARKERS)
        if marker:
            return ChallengeResult(True, "ddos-guard", f"маркер DDoS-Guard в теле: {marker}")
        marker = _find_marker(text, CLOUDFLARE_MARKERS)
        if marker:
            return ChallengeResult(True, "cloudflare", f"маркер Cloudflare в теле: {marker}")
        marker = _find_marker(text, GENERIC_MARKERS)
        if marker:
            return ChallengeResult(True, "unknown", f"общий маркер проверки в теле: {marker}")

    if status in HTML_CHALLENGE_STATUSES and _looks_like_html(text):
        return ChallengeResult(True, "unknown", f"HTML-страница вместо тела API при статусе {status}")

    return ChallengeResult(False)
