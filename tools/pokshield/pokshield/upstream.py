"""Слой curl_cffi: кэш сессий, отправка запроса, ротация impersonate."""

from __future__ import annotations

import functools
import logging
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable, Sequence
from urllib.parse import urljoin, urlsplit

import curl_cffi
from curl_cffi.requests import exceptions as curl_exceptions

from . import CURATED_PROFILES, DEFAULT_PROFILES, MAX_ATTEMPTS, MAX_BODY_BYTES
from .challenge import ChallengeResult, classify_challenge
from .cookiejar import CookieBridge, CookieState
from .protocol import ProtocolError, RequestSpec, WarmupSpec, describe_target, lowercase_headers, validate_target_url

log = logging.getLogger("pokshield.upstream")

#: Сколько challenge подряд понижают профиль в ротации.
DEMOTE_THRESHOLD = 2

#: На сколько секунд деградировавший профиль уезжает в конец ротации.
DEMOTE_TTL_S = 10 * 60.0

#: Максимум HTTP-редиректов, проверяемых через SSRF allow-list.
MAX_REDIRECTS = 5
_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})


class UpstreamError(Exception):
    """Сетевая ошибка при выполнении запроса через curl_cffi."""

    def __init__(self, message: str, *, code: str = "upstream_error", status: int = 502) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status


@dataclass(frozen=True, slots=True)
class ExecutionResult:
    """Результат выполнения запроса вместе с метаданными ротации."""

    status: int
    headers: dict[str, str]
    body: bytes
    elapsed_ms: float
    profile: str
    challenge: ChallengeResult
    challenge_attempts: int
    attempts: int
    cookies: CookieState


def installed_curl_cffi_version() -> str | None:
    """
    Возвращает версию установленного curl_cffi.

    :return: Версия строкой или `None`, если пакет недоступен.
    :rtype: `str` or `None`
    """
    try:
        import curl_cffi as module
    except Exception:  # noqa: BLE001 — healthz не должен падать из-за отсутствия пакета
        return None
    return str(getattr(module, "__version__", "unknown"))


@functools.lru_cache(maxsize=1)
def _known_profiles() -> frozenset[str]:
    """
    Профили, которые объявляет установленный curl_cffi (кэш на процесс).

    :return: Множество имён профилей; пустое, если интроспекция недоступна.
    :rtype: `frozenset[str]`
    """
    try:
        from typing import get_args

        from curl_cffi.requests.impersonate import BrowserTypeLiteral
    except Exception:  # noqa: BLE001 — на незнакомой версии перейдём к пробе сессией
        log.debug("не удалось прочитать список профилей curl_cffi — проверяю пробой")
        return frozenset()
    return frozenset(get_args(BrowserTypeLiteral))


def _probe_profile(name: str) -> bool:
    """
    Проверяет поддержку профиля созданием сессии (fallback, если нет списка).

    :param name: Имя профиля impersonate.
    :type name: `str`

    :return: `True`, если curl_cffi согласился создать сессию с этим профилем.
    :rtype: `bool`
    """
    try:
        session = curl_cffi.Session(impersonate=name)
    except Exception as exc:  # noqa: BLE001 — неподдерживаемый профиль не должен ронять старт
        log.debug("профиль impersonate %s не поддерживается curl_cffi: %s", name, exc)
        return False
    try:
        session.close()
    except Exception as exc:  # noqa: BLE001 — закрытие пробной сессии не критично
        log.debug("не удалось закрыть пробную сессию %s: %s", name, exc)
    return True


@functools.lru_cache(maxsize=8)
def _filter_supported(names: tuple[str, ...]) -> tuple[str, ...]:
    """Отбирает поддерживаемые профили один раз на набор (кэш)."""
    known = _known_profiles()
    supported: list[str] = []
    for name in names:
        if known:
            if name in known:
                supported.append(name)
            else:
                log.debug("профиль impersonate %s отсутствует в установленном curl_cffi", name)
            continue
        if _probe_profile(name):
            supported.append(name)
    return tuple(supported)


def supported_profiles(candidates: Sequence[str] | None = None) -> list[str]:
    """
    Отбирает профили impersonate, которые поддерживает установленный curl_cffi.

    Результат кэшируется на процесс: список профилей у выпущенного пакета не
    меняется, а вызывается функция на старте sidecar и в /healthz.

    :param candidates: Профили в порядке ротации (по умолчанию `CURATED_PROFILES`).
    :type candidates: `Sequence[str]` or `None`

    :return: Доступные профили в исходном порядке.
    :rtype: `list[str]`
    """
    names = tuple(candidates) if candidates is not None else CURATED_PROFILES
    return list(_filter_supported(names))


class SessionCache:
    """Кэш сессий curl_cffi по паре (impersonate, proxy)."""

    def __init__(self, *, proxy: str | None = None, verify: bool = True, requests_timeout: float = 30.0) -> None:
        self._proxy = proxy
        self._verify = verify
        self._requests_timeout = requests_timeout
        self._sessions: dict[tuple[str, str | None], curl_cffi.Session] = {}
        self._lock = threading.Lock()

    def get(self, impersonate: str) -> curl_cffi.Session:
        """
        Возвращает сессию для профиля, создавая её при первом обращении.

        :param impersonate: Профиль impersonate.
        :type impersonate: `str`

        :return: Сессия curl_cffi.
        :rtype: `curl_cffi.Session`
        """
        key = (impersonate, self._proxy)
        with self._lock:
            session = self._sessions.get(key)
            if session is None:
                session = curl_cffi.Session(
                    impersonate=impersonate,
                    timeout=self._requests_timeout,
                    proxy=self._proxy,
                    verify=self._verify,
                )
                self._sessions[key] = session
                log.debug(
                    "создана сессия curl_cffi: impersonate=%s, proxy=%s, verify=%s",
                    impersonate,
                    "задан" if self._proxy else "нет",
                    self._verify,
                )
            return session

    def close(self) -> None:
        """Закрывает все сессии."""
        with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
        for session in sessions:
            try:
                session.close()
            except Exception as exc:  # noqa: BLE001 — закрытие не должно падать
                log.debug("не удалось закрыть сессию curl_cffi: %s", exc)


def iso_moment(moment: float | None) -> str | None:
    """
    Переводит момент времени (epoch-секунды) в ISO-8601 UTC для /healthz.

    :param moment: Момент в epoch-секундах или `None`.
    :type moment: `float` or `None`

    :return: Строка вида `2026-11-25T11:00:00Z` или `None`.
    :rtype: `str` or `None`
    """
    if moment is None:
        return None
    try:
        return (
            datetime.fromtimestamp(moment, tz=timezone.utc)
            .isoformat(timespec="seconds")
            .replace("+00:00", "Z")
        )
    except (OverflowError, OSError, ValueError):
        return None


@dataclass(frozen=True, slots=True)
class ProfileStats:
    """Наблюдаемое состояние одного профиля ротации."""

    profile: str
    challenges: int
    last_ok_at: float | None
    demoted_until: float | None


class ProfileHealth:
    """
    Счётчики профилей: серия challenge временно понижает профиль в ротации.

    Профиль, давший `threshold` challenge подряд (без успешного ответа), уезжает
    в конец порядка ротации на `ttl_s` секунд. Любой успешный ответ снимает
    понижение и обнуляет серию. Состояние отдаётся в /healthz.profilesState.
    """

    def __init__(
        self,
        profiles: Sequence[str],
        *,
        threshold: int = DEMOTE_THRESHOLD,
        ttl_s: float = DEMOTE_TTL_S,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._lock = threading.Lock()
        self._threshold = max(1, int(threshold))
        self._ttl_s = max(0.0, float(ttl_s))
        self._clock = clock
        self._state: dict[str, ProfileStats] = {
            name: ProfileStats(name, 0, None, None) for name in profiles if name
        }

    @property
    def profiles(self) -> list[str]:
        """Профили в исходном порядке (без учёта понижения)."""
        with self._lock:
            return list(self._state)

    def record_challenge(self, profile: str) -> None:
        """Учитывает challenge профиля и понижает его при достижении порога."""
        with self._lock:
            stats = self._state.get(profile)
            if stats is None:
                return
            challenges = stats.challenges + 1
            demoted_until = stats.demoted_until
            if challenges >= self._threshold:
                demoted_until = self._clock() + self._ttl_s
                log.warning(
                    "профиль impersonate %s понижен в ротации на %.0f с: %d challenge подряд",
                    profile,
                    self._ttl_s,
                    challenges,
                )
            self._state[profile] = ProfileStats(profile, challenges, stats.last_ok_at, demoted_until)

    def record_ok(self, profile: str) -> None:
        """Успешный ответ: серия challenge обнуляется, понижение снимается."""
        with self._lock:
            stats = self._state.get(profile)
            if stats is None:
                return
            self._state[profile] = ProfileStats(profile, 0, self._clock(), None)

    def is_demoted(self, profile: str) -> bool:
        """Действует ли сейчас понижение профиля."""
        with self._lock:
            stats = self._state.get(profile)
            if stats is None or stats.demoted_until is None:
                return False
            return stats.demoted_until > self._clock()

    def order(self, profiles: Sequence[str] | None = None) -> tuple[str, ...]:
        """
        Порядок ротации: рабочие профили в исходном порядке, понижённые — в конце.

        :param profiles: Порядок-основа; по умолчанию профили этого объекта.
        :type profiles: `Sequence[str]` or `None`

        :return: Эффективный порядок профилей.
        :rtype: `tuple[str, ...]`
        """
        names = tuple(profiles) if profiles is not None else tuple(self.profiles)
        demoted = {name for name in names if self.is_demoted(name)}
        return tuple(name for name in names if name not in demoted) + tuple(
            name for name in names if name in demoted
        )

    def snapshot(self) -> list[dict[str, object]]:
        """
        Снимок состояния профилей для /healthz.profilesState.

        `demotedUntil` отдаётся только пока понижение действует: истёкший срок —
        это уже восстановленный профиль.

        :return: Список записей `{profile, challenges, lastOkAt, demotedUntil}`.
        :rtype: `list[dict[str, object]]`
        """
        with self._lock:
            now = self._clock()
            stats = list(self._state.values())
        return [
            {
                "profile": item.profile,
                "challenges": item.challenges,
                "lastOkAt": iso_moment(item.last_ok_at),
                "demotedUntil": iso_moment(
                    item.demoted_until
                    if item.demoted_until is not None and item.demoted_until > now
                    else None
                ),
            }
            for item in stats
        ]


class Rotator:
    """Порядок профилей и «победитель», который запоминается между запросами."""

    def __init__(
        self,
        profiles: Sequence[str],
        current: str | None = None,
        *,
        health: ProfileHealth | None = None,
    ) -> None:
        ordered = tuple(name for name in profiles if name)
        if not ordered:
            raise ValueError("список профилей impersonate пуст")
        self._profiles = ordered
        self._health = health
        self._lock = threading.Lock()
        self._current = current if current in ordered else ordered[0]

    @property
    def profiles(self) -> tuple[str, ...]:
        """Профили ротации в исходном порядке."""
        return self._profiles

    def _order(self) -> tuple[str, ...]:
        if self._health is None:
            return self._profiles
        return self._health.order(self._profiles)

    def _start(self) -> str:
        order = self._order()
        if self._current in order and (self._health is None or not self._health.is_demoted(self._current)):
            return self._current
        return order[0]

    @property
    def current(self) -> str:
        """Текущий (последний успешный или стартовый) профиль."""
        with self._lock:
            return self._start()

    def plan(self, attempts: int = MAX_ATTEMPTS, start: str | None = None) -> list[str]:
        """
        Строит список попыток: стартовый профиль и следующие по кругу.

        Понижённые (деградировавшие) профили стоят в конце порядка, поэтому
        попадают в попытки только после рабочих.

        :param attempts: Максимум попыток.
        :type attempts: `int`

        :param start: Профиль, явно заданный клиентом в запросе.
        :type start: `str` or `None`

        :return: Уникальные профили в порядке попыток.
        :rtype: `list[str]`
        """
        if attempts <= 0:
            return []
        with self._lock:
            order = self._order()
            base_index = order.index(self._start())
        sequence: list[str] = []
        if start:
            sequence.append(start)
        offset = order.index(start) + 1 if start in order else base_index
        for step in range(len(order)):
            name = order[(offset + step) % len(order)]
            if name not in sequence:
                sequence.append(name)
        return sequence[:attempts]

    def remember(self, profile: str) -> None:
        """
        Запоминает успешный профиль как стартовый для следующих запросов.

        :param profile: Профиль, который прошёл запрос без проверки.
        :type profile: `str`
        """
        with self._lock:
            if profile in self._profiles:
                self._current = profile


def _describe_exception(exc: Exception) -> tuple[str, str, int]:
    """Переводит ошибку curl_cffi в код, сообщение и HTTP-статус для клиента."""
    text = str(exc).strip() or exc.__class__.__name__
    if isinstance(exc, curl_exceptions.Timeout):
        return "upstream_timeout", f"истёк таймаут запроса через curl_cffi: {text}", 504
    if isinstance(exc, curl_exceptions.SSLError):
        return "tls_error", f"ошибка TLS при запросе через curl_cffi: {text}", 502
    if isinstance(exc, curl_exceptions.ConnectionError):
        return "upstream_unavailable", f"не удалось соединиться с upstream через curl_cffi: {text}", 502
    return "upstream_error", f"ошибка curl_cffi: {text}", 502


class Upstream:
    """Выполняет запросы через curl_cffi с ротацией профиля при проверке."""

    def __init__(
        self,
        *,
        profiles: Sequence[str] | None = None,
        impersonate: str | None = None,
        proxy: str | None = None,
        verify: bool = True,
        requests_timeout: float = 30.0,
        max_body_bytes: int = MAX_BODY_BYTES,
        attempts: int = MAX_ATTEMPTS,
        bridge: CookieBridge | None = None,
    ) -> None:
        resolved = tuple(profiles) if profiles is not None else ()
        if not resolved:
            # Порядок задаёт установленный curl_cffi: неподдерживаемые профили
            # отфильтрованы ещё до первого запроса и закешированы.
            resolved = tuple(supported_profiles() or DEFAULT_PROFILES)
        self.cache = SessionCache(proxy=proxy, verify=verify, requests_timeout=requests_timeout)
        self.health = ProfileHealth(resolved)
        self.rotator = Rotator(resolved, impersonate, health=self.health)
        self.bridge = bridge or CookieBridge()
        self._max_body_bytes = max_body_bytes
        self._attempts = attempts

    @property
    def profiles(self) -> list[str]:
        """Доступные профили ротации."""
        return list(self.rotator.profiles)

    @property
    def profiles_state(self) -> list[dict[str, object]]:
        """Состояние профилей для /healthz.profilesState."""
        return self.health.snapshot()

    @property
    def current_profile(self) -> str:
        """Текущий профиль, который используется первым."""
        return self.rotator.current

    def close(self) -> None:
        """Закрывает все сессии curl_cffi."""
        self.cache.close()

    def execute(self, spec: RequestSpec) -> ExecutionResult:
        """
        Выполняет запрос, ротируя профиль при антибот-проверке.

        :param spec: Проверенное описание запроса.
        :type spec: `RequestSpec`

        :raises UpstreamError: если запрос не удалось выполнить.
        :return: Ответ upstream и метаданные ротации.
        :rtype: `ExecutionResult`
        """
        host = urlsplit(spec.url).hostname or ""
        plan = self.rotator.plan(self._attempts, start=spec.impersonate)
        applied: set[str] = set()
        challenge_attempts = 0
        result: ExecutionResult | None = None

        for index, profile in enumerate(plan, start=1):
            session = self.cache.get(profile)
            if profile not in applied:
                # Входные cookies применяем один раз на сессию: иначе повторная
                # попытка вернула бы в банку устаревшие значения клиента.
                if spec.cookies:
                    self.bridge.apply(session, host, spec.cookies)
                applied.add(profile)
            before = self.bridge.snapshot(session, host)
            started = time.monotonic()
            try:
                current_url = spec.url
                current_method = spec.method
                current_body = spec.body
                current_headers = dict(spec.headers)
                response = None
                for _hop in range(MAX_REDIRECTS + 1):
                    response = session.request(
                        method=current_method,
                        url=current_url,
                        headers=current_headers,
                        data=current_body,
                        timeout=spec.timeout_s,
                        allow_redirects=False,
                    )
                    if response.status_code not in _REDIRECT_STATUSES:
                        break
                    location = response.headers.get("location")
                    if not location:
                        break
                    next_url = urljoin(current_url, location)
                    try:
                        validate_target_url(next_url, code_on_forbidden="forbidden_redirect", status_on_forbidden=403)
                    except ProtocolError as exc:
                        raise UpstreamError(exc.message, code=exc.code, status=exc.status) from exc
                    if response.status_code in (301, 302, 303) and current_method not in ("GET", "HEAD"):
                        current_method = "GET"
                        current_body = None
                        current_headers.pop("content-length", None)
                        current_headers.pop("content-type", None)
                    current_url = next_url
                assert response is not None
            except curl_exceptions.RequestException as exc:
                code, message, status = _describe_exception(exc)
                log.error(
                    "запрос %s %s профилем %s не выполнен: %s",
                    spec.method,
                    describe_target(spec.url),
                    profile,
                    message,
                )
                raise UpstreamError(message, code=code, status=status) from exc

            elapsed_ms = (time.monotonic() - started) * 1000.0
            body = response.content or b""
            if len(body) > self._max_body_bytes:
                raise UpstreamError(
                    f"ответ upstream больше {self._max_body_bytes} байт (получено {len(body)})",
                    code="response_too_large",
                )
            headers = lowercase_headers(response.headers.multi_items())
            challenge = classify_challenge(
                status=response.status_code,
                headers=headers,
                body=body,
                content_type=headers.get("content-type"),
            )
            cookies = self.bridge.collect(session, host, before)
            if challenge.detected:
                challenge_attempts += 1
            result = ExecutionResult(
                status=response.status_code,
                headers=headers,
                body=body,
                elapsed_ms=round(elapsed_ms, 3),
                profile=profile,
                challenge=challenge,
                challenge_attempts=challenge_attempts,
                attempts=index,
                cookies=cookies,
            )
            if not challenge.detected:
                self.health.record_ok(profile)
                self.rotator.remember(profile)
                log.debug(
                    "запрос %s выполнен профилем %s: HTTP %d за %.0f мс",
                    spec.method,
                    profile,
                    response.status_code,
                    elapsed_ms,
                )
                return result
            self.health.record_challenge(profile)
            log.warning(
                "антибот-проверка (%s) при запросе %s: профиль %s, попытка %d из %d — пробую следующий профиль",
                challenge.kind or "unknown",
                describe_target(spec.url),
                profile,
                index,
                len(plan),
            )

        # Все попытки упёрлись в проверку: отдаём последний ответ как есть.
        if result is None:
            raise UpstreamError("не удалось выполнить запрос: список профилей ротации пуст")
        return result
    def warmup(self, spec: WarmupSpec) -> ExecutionResult:
        """
        Прогревает страницу PlayerOK тем же механизмом ротации, что и запросы.

        Заголовки не задаём: профиль impersonate сам подставляет браузерные
        Accept/Sec-Fetch-*, и DDoS-Guard видит консистентный отпечаток. Решённая
        проверка остаётся в cookie-банке сессии профиля, поэтому следующие
        API-запросы этого профиля уже не тратят попытки на challenge.

        :param spec: Проверенное описание прогрева.
        :type spec: `WarmupSpec`

        :raises UpstreamError: если запрос не удалось выполнить.
        :return: Ответ upstream и метаданные ротации.
        :rtype: `ExecutionResult`
        """
        request = RequestSpec(
            method="GET",
            url=spec.url,
            headers={},
            body=None,
            timeout_s=spec.timeout_s,
            impersonate=spec.impersonate,
            cookies=spec.cookies,
        )
        log.debug("прогрев %s", describe_target(spec.url))
        return self.execute(request)
