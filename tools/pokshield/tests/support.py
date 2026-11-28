"""Общие фикстуры тестов pokshield: fake-upstream и sidecar в отдельном потоке.

Тесты полностью офлайновые: сеть ограничена loopback (127.0.0.1).
"""

from __future__ import annotations

import base64
import http.client
import json
import logging
import os
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

PACKAGE_ROOT = Path(__file__).resolve().parent.parent
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from pokshield import MAX_BODY_BYTES  # noqa: E402
from pokshield.server import Settings, create_http_server  # noqa: E402

# Логи sidecar в тестах не нужны: проверки валидируются по состоянию /healthz,
# а не по тексту stderr.
logging.getLogger("pokshield").addHandler(logging.NullHandler())
logging.getLogger("pokshield").propagate = False

_UNSET = object()


class FakeUpstream:
    """Локальный upstream на 127.0.0.1 с заранее заданными ответами."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._hits: dict[str, int] = {}
        self._cookie_headers: dict[str, str | None] = {}
        self._quarantine = 0
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), self._make_handler())
        self._server.daemon_threads = True
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            kwargs={"poll_interval": 0.02},
            daemon=True,
        )
        self._thread.start()

    @property
    def port(self) -> int:
        return int(self._server.server_address[1])

    def url(self, path: str) -> str:
        return f"http://127.0.0.1:{self.port}{path}"

    def quarantine(self, hits: int) -> None:
        """Первые `hits` обращений к /sticky отвечают проверкой DDoS-Guard."""
        with self._lock:
            self._quarantine = hits

    def hits(self, path: str) -> int:
        with self._lock:
            return self._hits.get(path, 0)

    def cookie_header(self, path: str) -> str | None:
        """Заголовок Cookie последнего запроса к пути (проверка проброса cookies)."""
        with self._lock:
            return self._cookie_headers.get(path)

    def close(self) -> None:
        server, self._server = self._server, None  # type: ignore[assignment]
        if server is not None:
            server.shutdown()
            server.server_close()

    def _record(self, path: str, cookie_header: str | None = None) -> int:
        with self._lock:
            self._hits[path] = self._hits.get(path, 0) + 1
            self._cookie_headers[path] = cookie_header
            return self._hits[path]

    def _make_handler(self) -> type[BaseHTTPRequestHandler]:
        upstream = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt: str, *args: Any) -> None:
                pass

            def do_GET(self) -> None:  # noqa: N802
                self._handle()

            def do_POST(self) -> None:  # noqa: N802
                self._handle()

            def do_DELETE(self) -> None:  # noqa: N802
                self._handle()

            def _handle(self) -> None:
                path = urlsplit(self.path).path
                hit = upstream._record(path, self.headers.get("cookie"))
                raw_length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(raw_length) if raw_length else b""
                if path == "/ok":
                    self._send(
                        200,
                        b'{"data":{"viewer":null}}',
                        extra=(
                            ("Set-Cookie", "cf_clearance=fresh-token; Domain=127.0.0.1; Path=/"),
                            ("Set-Cookie", "__ddg5=rotated; Path=/"),
                            ("X-Custom-Header", "Value"),
                        ),
                    )
                elif path == "/echo":
                    payload = {
                        "method": self.command,
                        "headers": {name.lower(): value for name, value in self.headers.items()},
                        "bodyBase64": base64.b64encode(body).decode("ascii"),
                    }
                    self._send(200, json.dumps(payload).encode("utf-8"))
                elif path == "/warm":
                    # Главная страница без признаков проверки: DDoS-Guard ставит
                    # свои __ddg*-cookies уже на первый заход и отдаёт 200.
                    page = (
                        b"<!doctype html><html><head><title>PlayerOK</title></head>"
                        b"<body><div id=\"root\">marketplace</div></body></html>"
                    )
                    self._send(
                        200,
                        page,
                        content_type="text/html; charset=utf-8",
                        extra=(
                            ("Set-Cookie", "__ddg1_=warm-ddg1; Domain=127.0.0.1; Path=/"),
                            ("Set-Cookie", "__ddg2_=warm-ddg2; Path=/"),
                            ("Set-Cookie", "__ddg5_=warm-ddg5; Path=/"),
                            ("Set-Cookie", "cf_clearance=warm-token; Domain=127.0.0.1; Path=/"),
                        ),
                    )
                elif path == "/challenge":
                    self._send_challenge()
                elif path == "/sticky":
                    with upstream._lock:
                        quarantine = upstream._quarantine
                    if hit <= quarantine:
                        self._send_challenge()
                    else:
                        self._send(
                            200,
                            b'{"data":{"viewer":null,"sticky":true}}',
                            extra=(("Set-Cookie", "__ddg5=sticky; Path=/"),),
                        )
                elif path == "/big":
                    self._send(200, b"x" * 4096)
                elif path == "/redirect-ssrf":
                    self._send(
                        302,
                        b"",
                        content_type="text/plain",
                        extra=(("Location", "http://169.254.169.254/latest/meta-data/"),),
                    )
                else:
                    self._send(404, b'{"error":"not found"}')

            def _send_challenge(self) -> None:
                body = (
                    b'<!doctype html><html><head><title>DDoS-Guard</title></head>'
                    b'<body><script src="/.well-known/ddos-guard/js-challenge/index.js"></script>'
                    b"</body></html>"
                )
                self._send(
                    403,
                    body,
                    content_type="text/html; charset=UTF-8",
                    extra=(("server", "ddos-guard"), ("Set-Cookie", "__ddg7_=1; Path=/")),
                )

            def _send(
                self,
                status: int,
                body: bytes,
                content_type: str = "application/json; charset=utf-8",
                extra: tuple[tuple[str, str], ...] = (),
            ) -> None:
                self.send_response_only(status)
                self.send_header("content-type", content_type)
                self.send_header("content-length", str(len(body)))
                for name, value in extra:
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(body)

        return Handler


class SidecarFixture:
    """Поднимает sidecar на свободном порту и общается с ним по HTTP."""

    def __init__(
        self,
        *,
        token: str = "test-token",
        max_body_bytes: int = MAX_BODY_BYTES,
        timeout: float = 10.0,
        max_concurrent: int = 8,
        allowed_hosts: str | None = "127.0.0.1,playerok.com,.playerok.com",
    ) -> None:
        self._prev_allowed_hosts = os.environ.get("PKSHIELD_ALLOWED_HOSTS")
        if allowed_hosts is None:
            os.environ.pop("PKSHIELD_ALLOWED_HOSTS", None)
        else:
            os.environ["PKSHIELD_ALLOWED_HOSTS"] = allowed_hosts
        settings = Settings(
            port=0,
            host="127.0.0.1",
            token=token,
            max_body_bytes=max_body_bytes,
            timeout=timeout,
            max_concurrent=max_concurrent,
        )
        self.token = token
        self.server, self.state = create_http_server(settings)
        self.port = int(self.server.server_address[1])
        self._thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.02},
            daemon=True,
        )
        self._thread.start()

    def close(self) -> None:
        if self._prev_allowed_hosts is None:
            os.environ.pop("PKSHIELD_ALLOWED_HOSTS", None)
        else:
            os.environ["PKSHIELD_ALLOWED_HOSTS"] = self._prev_allowed_hosts
        self.server.shutdown()
        self.server.server_close()
        self.state.upstream.close()

    def raw(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
        timeout: float = 20.0,
    ) -> tuple[int, dict[str, Any]]:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            data = response.read()
            return response.status, (json.loads(data.decode("utf-8")) if data else {})
        finally:
            connection.close()

    def healthz(self) -> tuple[int, dict[str, Any]]:
        return self.raw("GET", "/healthz")

    def post_warmup(
        self,
        payload: Any | None = None,
        *,
        token: Any = _UNSET,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        """POST /v1/warmup: тело может быть пустым (прогрев главной по умолчанию)."""
        body = b"" if payload is None else json.dumps(payload).encode("utf-8")
        request_headers = {"content-type": "application/json"}
        header_token = self.token if token is _UNSET else token
        if header_token is not None:
            request_headers["x-pokshield-token"] = str(header_token)
        if headers:
            request_headers.update(headers)
        return self.raw("POST", "/v1/warmup", body=body or None, headers=request_headers)

    def post_request(
        self,
        payload: Any,
        *,
        token: Any = _UNSET,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        body = json.dumps(payload).encode("utf-8")
        request_headers = {"content-type": "application/json"}
        header_token = self.token if token is _UNSET else token
        if header_token is not None:
            request_headers["x-pokshield-token"] = str(header_token)
        if headers:
            request_headers.update(headers)
        return self.raw("POST", "/v1/request", body=body, headers=request_headers)


def dead_port() -> int:
    """Возвращает порт, на котором гарантированно никто не слушает."""
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])
    finally:
        probe.close()
