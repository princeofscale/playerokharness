"""Тесты CLI: --check, запуск без токена и без порта."""

from __future__ import annotations

import http.client
import json
import os
import signal
import subprocess
import sys
import threading
import unittest

import support

from pokshield.upstream import supported_profiles

PACKAGE_ROOT = support.PACKAGE_ROOT


def run_cli(*args: str, with_token: bool = False) -> subprocess.CompletedProcess:
    """Запускает `python -m pokshield` из корня пакета."""
    environment = os.environ.copy()
    environment.pop("PKSHIELD_TOKEN", None)
    if with_token:
        environment["PKSHIELD_TOKEN"] = "test-token"
    return subprocess.run(
        [sys.executable, "-m", "pokshield", *args],
        cwd=str(PACKAGE_ROOT),
        capture_output=True,
        text=True,
        timeout=60,
        env=environment,
    )


class CliTest(unittest.TestCase):
    """Проверяет поведение CLI без запуска сервера."""

    def test_check_reports_json(self):
        try:
            import curl_cffi  # noqa: F401
        except Exception:
            self.skipTest("curl_cffi не установлен")
        result = run_cli("--check")
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(set(report), {"ok", "python", "curl_cffi", "profiles"})
        self.assertTrue(report["ok"])
        # Набор профилей динамический: только те, что знает установленный curl_cffi.
        self.assertEqual(report["profiles"], supported_profiles())
        self.assertIn("chrome", report["profiles"])
        self.assertFalse(report["curl_cffi"].startswith("0.14"))

    def test_check_with_unknown_profile_fails(self):
        result = run_cli("--check", "--impersonate", "netscape")
        self.assertEqual(result.returncode, 1)
        self.assertFalse(json.loads(result.stdout)["ok"])

    def test_run_without_token_starts_fail_closed(self):
        """Без PKSHIELD_TOKEN sidecar всё равно стартует, но /v1/* отвечает 401."""
        environment = os.environ.copy()
        environment.pop("PKSHIELD_TOKEN", None)
        process = subprocess.Popen(
            [sys.executable, "-m", "pokshield", "--port", "0"],
            cwd=str(PACKAGE_ROOT),
            env=environment,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        line_holder: dict[str, str] = {}

        def read_ready() -> None:
            line_holder["line"] = process.stdout.readline()  # type: ignore[union-attr]

        reader = threading.Thread(target=read_ready, daemon=True)
        reader.start()
        reader.join(30)
        try:
            line = line_holder.get("line", "")
            self.assertTrue(line.startswith("{"), f"нет ready-строки; stderr={process.stderr.read() if process.poll() is not None else ''}")
            ready = json.loads(line)
            port = int(ready["port"])
            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
            try:
                connection.request(
                    "POST",
                    "/v1/request",
                    body=b'{"url": "https://playerok.com/graphql"}',
                    headers={"content-type": "application/json"},
                )
                response = connection.getresponse()
                payload = json.loads(response.read().decode("utf-8"))
                self.assertEqual(response.status, 401)
                self.assertEqual(payload["error"]["code"], "unauthorized")
                self.assertIn("PKSHIELD_TOKEN", payload["error"]["message"])
            finally:
                connection.close()
        finally:
            process.send_signal(signal.SIGTERM)
            self.assertEqual(process.wait(timeout=20), 0, "SIGTERM должен завершать sidecar с кодом 0")

    def test_run_without_port_fails(self):
        result = run_cli(with_token=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("--port", result.stderr)

    def test_run_with_non_loopback_host_fails(self):
        result = run_cli("--port", "0", "--host", "0.0.0.0", with_token=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("loopback", result.stderr)


if __name__ == "__main__":
    unittest.main()
