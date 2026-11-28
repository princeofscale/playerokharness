"""Тесты вспомогательных функций сервера без поднятия HTTP."""

from __future__ import annotations

import unittest

import support  # noqa: F401

from pokshield import MAX_BODY_BYTES, MAX_CONCURRENT, SERVICE_NAME
from pokshield.server import REQUEST_OVERHEAD_BYTES, ServiceState, Settings, _is_loopback, _tokens_equal
from pokshield.upstream import Upstream


class LoopbackCheckTest(unittest.TestCase):
    """Проверяет отбор loopback-клиентов."""

    def test_loopback_addresses(self):
        for address in ("127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1"):
            with self.subTest(address=address):
                self.assertTrue(_is_loopback(address))

    def test_remote_and_garbage_addresses(self):
        for address in ("10.1.2.3", "8.8.8.8", "::ffff:10.0.0.1", "example.com", ""):
            with self.subTest(address=address):
                self.assertFalse(_is_loopback(address))


class TokenCompareTest(unittest.TestCase):
    """Проверяет сравнение токена."""

    def test_equal_tokens(self):
        self.assertTrue(_tokens_equal("abc", "abc"))

    def test_different_tokens(self):
        self.assertFalse(_tokens_equal("abc", "abd"))
        self.assertFalse(_tokens_equal("", "abc"))

    def test_empty_expected_never_matches(self):
        self.assertFalse(_tokens_equal("", ""))


class SettingsTest(unittest.TestCase):
    """Проверяет производные параметры запуска."""

    def test_defaults(self):
        settings = Settings()
        self.assertEqual(settings.host, "127.0.0.1")
        self.assertEqual(settings.max_body_bytes, MAX_BODY_BYTES)
        self.assertEqual(settings.max_concurrent, MAX_CONCURRENT)

    def test_max_request_bytes_covers_base64(self):
        settings = Settings(max_body_bytes=1024)
        self.assertEqual(settings.max_request_bytes, int(1024 * 4 / 3) + REQUEST_OVERHEAD_BYTES)


class HealthzShapeTest(unittest.TestCase):
    """Проверяет состав /healthz без сетевых запросов."""

    def test_healthz_fields(self):
        state = ServiceState(Settings(token="test-token"), Upstream())
        try:
            payload = state.healthz()
        finally:
            state.upstream.close()
        self.assertEqual(
            set(payload),
            {
                "ok",
                "service",
                "version",
                "python",
                "curl_cffi",
                "impersonate",
                "profiles",
                "profilesState",
                "requests",
                "challenges",
                "warmups",
                "warmupAt",
                "lastError",
            },
        )
        self.assertEqual(payload["service"], SERVICE_NAME)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["impersonate"], "chrome")
        self.assertEqual(payload["requests"], 0)
        self.assertEqual(payload["challenges"], 0)
        self.assertEqual(payload["warmups"], 0)
        self.assertIsNone(payload["warmupAt"])
        self.assertIsNone(payload["lastError"])
        self.assertEqual(
            [item["profile"] for item in payload["profilesState"]],
            payload["profiles"],
        )
        self.assertEqual(
            set(payload["profilesState"][0]),
            {"profile", "challenges", "lastOkAt", "demotedUntil"},
        )

    def test_counters(self):
        state = ServiceState(Settings(token="test-token"), Upstream())
        try:
            state.begin_request()
            state.begin_request()
            state.record_challenges(2)
            state.record_challenges(0)
            state.record_warmup()
            state.record_error("ошибка")
            payload = state.healthz()
        finally:
            state.upstream.close()
        self.assertEqual(payload["requests"], 2)
        self.assertEqual(payload["challenges"], 2)
        self.assertEqual(payload["warmups"], 1)
        self.assertIsNotNone(payload["warmupAt"])
        self.assertEqual(payload["lastError"], "ошибка")


if __name__ == "__main__":
    unittest.main()
