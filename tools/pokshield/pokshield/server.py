"""HTTP-сервер sidecar: GET /healthz и POST /v1/request.

Сервер слушает только loopback, проверяет токен из `PKSHIELD_TOKEN` и ограничивает
число одновременных upstream-запросов. Бизнес-логики PlayerOK здесь нет.
"""

from __future__ import annotations

import hmac
import ipaddress
import json
import logging
import platform
import signal
import threading
import time
from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlsplit

from . import (
    MAX_BODY_BYTES,
    MAX_CONCURRENT,
    SERVICE_NAME,
    TOKEN_HEADER,
    __version__,
)
from .protocol import (
    ProtocolError,
    RequestSpec,
    describe_target,
    encode_body,
    json_dumps,
    parse_request_payload,
    parse_warmup_payload,
)
from .upstream import (
    Upstream,
    UpstreamError,
    installed_curl_cffi_version,
    iso_moment,
    supported_profiles,
)

log = logging.getLogger("pokshield.server")

#: Сколько секунд запрос может ждать свободный слот семафора.
QUEUE_TIMEOUT_S = 60.0

#: Таймаут чтения запроса клиента, секунд.
CLIENT_TIMEOUT_S = 120.0

#: Запас на base64-накладные при проверке content-length.
REQUEST_OVERHEAD_BYTES = 1024 * 1024


@dataclass(frozen=True, slots=True)
class Settings:
    """Параметры запуска sidecar."""

    port: int = 0
    host: str = "127.0.0.1"
    impersonate: str | None = None
    proxy: str | None = None
    timeout: float = 30.0
    log_level: str = "info"
    token: str = ""
    max_body_bytes: int = MAX_BODY_BYTES
    max_concurrent: int = MAX_CONCURRENT

    @property
    def max_request_bytes(self) -> int:
        """Предельный размер JSON-тела запроса с учётом base64."""
        return int(self.max_body_bytes * 4 / 3) + REQUEST_OVERHEAD_BYTES


class ServiceState:
    """Общее состояние sidecar: upstream, семафор и счётчики для /healthz."""

    def __init__(self, settings: Settings, upstream: Upstream) -> None:
        self.settings = settings
        self.upstream = upstream
        self.semaphore = threading.BoundedSemaphore(settings.max_concurrent)
        self._lock = threading.Lock()
        self._requests = 0
        self._challenges = 0
        self._warmups = 0
        self._warmup_at: float | None = None
        self._last_error: str | None = None

    def begin_request(self) -> None:
        """Учитывает обслуженный запрос."""
        with self._lock:
            self._requests += 1

    def record_challenges(self, count: int) -> None:
        """Учитывает обнаруженные антибот-проверки."""
        if count <= 0:
            return
        with self._lock:
            self._challenges += count

    def record_warmup(self) -> None:
        """Учитывает прогрев главной страницы для /healthz."""
        with self._lock:
            self._warmups += 1
            self._warmup_at = time.time()

    def record_error(self, message: str) -> None:
        """Запоминает последнюю ошибку для /healthz."""
        with self._lock:
            self._last_error = message

    @property
    def requests(self) -> int:
        """Сколько запросов обслужено."""
        with self._lock:
            return self._requests

    @property
    def challenges(self) -> int:
        """Сколько антибот-проверок встречено."""
        with self._lock:
            return self._challenges

    @property
    def warmups(self) -> int:
        """Сколько прогревов выполнено."""
        with self._lock:
            return self._warmups

    @property
    def warmup_at(self) -> str | None:
        """Момент последнего прогрева в ISO-8601 UTC или `None`."""
        with self._lock:
            return iso_moment(self._warmup_at)

    @property
    def last_error(self) -> str | None:
        """Текст последней ошибки или `None`."""
        with self._lock:
            return self._last_error

    def healthz(self) -> dict[str, Any]:
        """Собирает ответ /healthz."""
        return {
            "ok": True,
            "service": SERVICE_NAME,
            "version": __version__,
            "python": platform.python_version(),
            "curl_cffi": installed_curl_cffi_version(),
            "impersonate": self.upstream.current_profile,
            "profiles": self.upstream.profiles,
            "profilesState": self.upstream.profiles_state,
            "requests": self.requests,
            "challenges": self.challenges,
            "warmups": self.warmups,
            "warmupAt": self.warmup_at,
            "lastError": self.last_error,
        }


def _is_loopback(address: str) -> bool:
    """Проверяет, что адрес (в том числе IPv4-mapped) принадлежит loopback."""
    try:
        parsed = ipaddress.ip_address(address)
    except ValueError:
        return False
    mapped = getattr(parsed, "ipv4_mapped", None)
    if mapped is not None:
        parsed = mapped
    return parsed.is_loopback


def _tokens_equal(provided: str, expected: str) -> bool:
    """Сравнивает токены за постоянное время."""
    if not provided or not expected:
        return False
    try:
        return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))
    except Exception:  # noqa: BLE001 — сравнение не должно ронять обработчик
        return False


class SidecarHandler(BaseHTTPRequestHandler):
    """Обработчик HTTP-запросов к sidecar."""

    protocol_version = "HTTP/1.1"
    server_version = f"{SERVICE_NAME}/{__version__}"
    sys_version = ""
    timeout = CLIENT_TIMEOUT_S
    service_state: ServiceState

    # --- логирование -----------------------------------------------------

    def log_request(self, code: int | str = "-", size: int | str = "-") -> None:
        log.debug("%s %s -> %s", self.command, self.path, code)

    def log_message(self, fmt: str, *args: Any) -> None:
        log.debug("HTTP %s: %s", self.command, fmt % args)

    # --- маршруты ---------------------------------------------------------

    def do_GET(self) -> None:  # noqa: N802 — имя задано BaseHTTPRequestHandler
        try:
            self._handle_get()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:  # noqa: BLE001 — один запрос не должен ронять сервер
            log.exception("непредвиденная ошибка при обработке GET %s", self.path)
            self._safe_fail(HTTPStatus.INTERNAL_SERVER_ERROR, "internal_error", "внутренняя ошибка sidecar")

    def do_POST(self) -> None:  # noqa: N802
        try:
            self._handle_post()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:  # noqa: BLE001
            log.exception("непредвиденная ошибка при обработке POST %s", self.path)
            self._safe_fail(HTTPStatus.INTERNAL_SERVER_ERROR, "internal_error", "внутренняя ошибка sidecar")

    def _handle_get(self) -> None:
        if not self._allow_client():
            return
        path = self._path()
        if path == "/healthz":
            self._send_json(HTTPStatus.OK, self.service_state.healthz())
            return
        if path.startswith("/v1/") and not self._authorize():
            return
        self._fail(HTTPStatus.NOT_FOUND, "not_found", f"маршрут {path} не поддерживается")

    def _handle_post(self) -> None:
        if not self._allow_client():
            return
        path = self._path()
        if path not in ("/v1/request", "/v1/warmup"):
            self._drain_request_body()
            if path.startswith("/v1/") and not self._authorize():
                return
            if path == "/healthz":
                self._fail(HTTPStatus.METHOD_NOT_ALLOWED, "method_not_allowed", "используйте GET /healthz")
                return
            self._fail(HTTPStatus.NOT_FOUND, "not_found", f"маршрут {path} не поддерживается")
            return

        if not self._authorize():
            self._drain_request_body()
            return

        if path == "/v1/warmup":
            self._handle_warmup()
            return

        try:
            payload = self._read_json_body()
            spec = parse_request_payload(
                payload,
                default_timeout=self.service_state.settings.timeout,
                max_body_bytes=self.service_state.settings.max_body_bytes,
            )
        except ProtocolError as exc:
            if exc.status >= 413:
                # Тело могло остаться непрочитанным — соединение не переиспользуем.
                self.close_connection = True
            log.warning("отклонён запрос: %s", exc.message)
            self._fail(exc.status, exc.code, exc.message)
            return

        self._execute(spec)

    def _handle_warmup(self) -> None:
        """
        POST /v1/warmup: прогревает главную PlayerOK тем же механизмом ротации.

        Семафор, таймауты и лимиты — те же, что у /v1/request. Ответ несёт
        признак проверки и cookie-банку: решённые __ddg*/cf_clearance остаются
        в сессии профиля и используются следующими API-запросами.
        """
        try:
            payload = self._read_json_body(empty_ok=True)
            spec = parse_warmup_payload(
                payload,
                default_timeout=self.service_state.settings.timeout,
            )
        except ProtocolError as exc:
            if exc.status >= 413:
                self.close_connection = True
            log.warning("отклонён прогрев: %s", exc.message)
            self._fail(exc.status, exc.code, exc.message)
            return

        state = self.service_state
        if not state.semaphore.acquire(timeout=QUEUE_TIMEOUT_S):
            self._fail(
                HTTPStatus.SERVICE_UNAVAILABLE,
                "busy",
                "слишком много одновременных запросов, повторите позже",
            )
            return
        try:
            outcome = state.upstream.warmup(spec)
        except UpstreamError as exc:
            state.record_error(exc.message)
            log.error("прогрев %s не выполнен: %s", describe_target(spec.url), exc.message)
            self._fail(exc.status, exc.code, exc.message)
            return
        except Exception as exc:  # noqa: BLE001 — изолируем сбой одного прогрева
            state.record_error(str(exc))
            log.exception("непредвиденная ошибка прогрева %s", describe_target(spec.url))
            self._fail(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                "internal_error",
                f"внутренняя ошибка sidecar: {exc}",
            )
            return
        finally:
            state.semaphore.release()

        state.record_warmup()
        state.record_challenges(outcome.challenge_attempts)
        ok = not outcome.challenge.detected and 200 <= outcome.status < 400
        result: dict[str, Any] = {
            "ok": ok,
            "status": outcome.status,
            "profile": outcome.profile,
            "challenge": outcome.challenge.detected,
            "elapsedMs": outcome.elapsed_ms,
            "cookies": {
                "header": outcome.cookies.header,
                "map": outcome.cookies.map,
                "updated": outcome.cookies.updated,
            },
        }
        if outcome.challenge.detected:
            result["challengeKind"] = outcome.challenge.kind or "unknown"
        self._send_json(HTTPStatus.OK, result)

    # --- вспомогательные методы ------------------------------------------

    def _path(self) -> str:
        try:
            return urlsplit(self.path).path or "/"
        except ValueError:
            return "/"

    def _client_is_loopback(self) -> bool:
        return _is_loopback(self.client_address[0])

    def _allow_client(self) -> bool:
        """Пропускает только loopback-клиентов."""
        if self._client_is_loopback():
            return True
        log.warning("отклонён не-loopback клиент: %s", self.client_address[0])
        self.close_connection = True
        self._fail(
            HTTPStatus.FORBIDDEN,
            "forbidden_client",
            "sidecar принимает только loopback-клиенты",
        )
        return False

    def _authorize(self) -> bool:
        expected = self.service_state.settings.token
        provided = self.headers.get(TOKEN_HEADER, "")
        if _tokens_equal(provided, expected):
            return True
        log.warning("отклонён запрос без верного токена: %s %s", self.command, self.path)
        if not expected:
            message = f"на sidecar не задан PKSHIELD_TOKEN, поэтому {TOKEN_HEADER} не может совпасть"
        else:
            message = f"неверный или отсутствующий токен {TOKEN_HEADER}"
        self._fail(HTTPStatus.UNAUTHORIZED, "unauthorized", message)
        return False

    def _read_json_body(self, *, empty_ok: bool = False) -> Any:
        """
        Читает JSON-тело запроса.

        :param empty_ok: Разрешить пустое тело и вернуть `{}` (нужно /v1/warmup).
        :type empty_ok: `bool`
        """
        raw_length = self.headers.get("content-length")
        if raw_length is None:
            if empty_ok:
                return {}
            raise ProtocolError("отсутствует заголовок content-length", code="bad_request")
        try:
            length = int(raw_length)
        except ValueError as exc:
            raise ProtocolError("некорректный content-length", code="bad_request") from exc
        if length <= 0:
            if empty_ok:
                return {}
            raise ProtocolError("пустое тело запроса", code="bad_request")
        limit = self.service_state.settings.max_request_bytes
        if length > limit:
            raise ProtocolError(
                f"тело запроса больше {limit} байт",
                code="body_too_large",
                status=413,
            )
        chunks = bytearray()
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(remaining, 65536))
            if not chunk:
                raise ProtocolError("не удалось дочитать тело запроса", code="bad_request")
            chunks.extend(chunk)
            remaining -= len(chunk)
        try:
            text = bytes(chunks).decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ProtocolError("тело запроса должно быть в UTF-8", code="bad_request") from exc
        try:
            return json.loads(text)
        except json.JSONDecodeError as exc:
            raise ProtocolError(f"тело запроса не является корректным JSON: {exc.msg}", code="bad_json") from exc

    def _drain_request_body(self) -> None:
        """Дочитывает тело запроса, чтобы соединение не сбилось."""
        raw_length = self.headers.get("content-length")
        if raw_length is None:
            return
        try:
            remaining = int(raw_length)
        except ValueError:
            self.close_connection = True
            return
        if remaining <= 0:
            return
        if remaining > self.service_state.settings.max_request_bytes:
            self.close_connection = True
            return
        while remaining > 0:
            chunk = self.rfile.read(min(remaining, 65536))
            if not chunk:
                break
            remaining -= len(chunk)

    def _execute(self, spec: RequestSpec) -> None:
        state = self.service_state
        if not state.semaphore.acquire(timeout=QUEUE_TIMEOUT_S):
            self._fail(HTTPStatus.SERVICE_UNAVAILABLE, "busy", "слишком много одновременных запросов, повторите позже")
            return
        try:
            state.begin_request()
            outcome = state.upstream.execute(spec)
        except UpstreamError as exc:
            state.record_error(exc.message)
            log.error("запрос %s %s не выполнен: %s", spec.method, describe_target(spec.url), exc.message)
            self._fail(exc.status, exc.code, exc.message)
            return
        except Exception as exc:  # noqa: BLE001 — изолируем сбой одного запроса
            state.record_error(str(exc))
            log.exception("непредвиденная ошибка запроса %s %s", spec.method, describe_target(spec.url))
            self._fail(HTTPStatus.INTERNAL_SERVER_ERROR, "internal_error", f"внутренняя ошибка sidecar: {exc}")
            return
        finally:
            state.semaphore.release()

        state.record_challenges(outcome.challenge_attempts)
        payload: dict[str, Any] = {"status": outcome.status, "headers": outcome.headers}
        payload.update(encode_body(outcome.body))
        payload["challenge"] = outcome.challenge.detected
        if outcome.challenge.detected:
            payload["challengeKind"] = outcome.challenge.kind or "unknown"
        payload["impersonate"] = outcome.profile
        payload["elapsedMs"] = outcome.elapsed_ms
        payload["cookies"] = {
            "header": outcome.cookies.header,
            "map": outcome.cookies.map,
            "updated": outcome.cookies.updated,
        }
        self._send_json(HTTPStatus.OK, payload)

    def _send_json(self, status: int | HTTPStatus, payload: Any) -> None:
        data = json_dumps(payload).encode("utf-8")
        self.send_response(int(status))
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.send_header("cache-control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _fail(self, status: int | HTTPStatus, code: str, message: str) -> None:
        self._send_json(status, {"error": {"code": code, "message": message}})

    def _safe_fail(self, status: int | HTTPStatus, code: str, message: str) -> None:
        try:
            self._fail(status, code, message)
        except Exception:  # noqa: BLE001
            self.close_connection = True


class SidecarHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer с очередью соединений под 8 одновременных запросов."""

    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64


def create_http_server(settings: Settings, upstream: Upstream | None = None) -> tuple[SidecarHTTPServer, ServiceState]:
    """
    Создаёт HTTP-сервер sidecar, не запуская его.

    :param settings: Параметры запуска.
    :type settings: `Settings`

    :param upstream: Готовый upstream (используется в тестах).
    :type upstream: `Upstream` or `None`

    :return: Сервер и разделяемое состояние.
    :rtype: `tuple[SidecarHTTPServer, ServiceState]`
    """
    if not settings.token:
        # Fail-closed: без токена /v1/* отвечают 401, но /healthz остаётся доступен
        # для диагностики — запуск без PKSHIELD_TOKEN не должен выглядеть поломкой.
        log.warning("PKSHIELD_TOKEN не задан: все запросы к /v1/* будут отклонены с кодом 401")
    if upstream is None:
        profiles = supported_profiles() or ["chrome"]
        upstream = Upstream(
            profiles=profiles,
            impersonate=settings.impersonate,
            proxy=settings.proxy,
            requests_timeout=settings.timeout,
            max_body_bytes=settings.max_body_bytes,
        )
    state = ServiceState(settings, upstream)

    class _Handler(SidecarHandler):
        service_state = state

    httpd = SidecarHTTPServer((settings.host, settings.port), _Handler)
    return httpd, state


def serve(settings: Settings) -> int:
    """
    Запускает sidecar и блокируется до SIGTERM/SIGINT.

    :param settings: Параметры запуска.
    :type settings: `Settings`

    :return: Код выхода (0 — штатная остановка).
    :rtype: `int`
    """
    httpd, state = create_http_server(settings)
    host, port = httpd.server_address[0], httpd.server_address[1]
    log.info(
        "pokshield %s слушает http://%s:%d (профили: %s)",
        __version__,
        host,
        port,
        ", ".join(state.upstream.profiles),
    )
    # Готовая строка для process-manager'а: порт может быть выбран системой.
    print(
        json_dumps({"ready": True, "service": SERVICE_NAME, "version": __version__, "host": host, "port": port}),
        flush=True,
    )

    stop = threading.Event()

    def _handle_signal(signum: int, frame: Any) -> None:
        name = signal.Signals(signum).name
        if stop.is_set():
            return
        stop.set()
        log.info("получен %s, останавливаю sidecar", name)
        threading.Thread(target=httpd.shutdown, name="pokshield-shutdown", daemon=True).start()

    previous_handlers: dict[int, Any] = {}
    for signal_number in (signal.SIGTERM, signal.SIGINT):
        previous_handlers[signal_number] = signal.signal(signal_number, _handle_signal)
    try:
        httpd.serve_forever(poll_interval=0.2)
    finally:
        for signal_number, handler in previous_handlers.items():
            signal.signal(signal_number, handler)
        httpd.server_close()
        state.upstream.close()
        log.info("sidecar остановлен")
    return 0
