"""Тесты прогрева главной страницы, динамических профилей и понижения в ротации."""

from __future__ import annotations

import json
import unittest
from unittest import mock

import support

from pokshield import CURATED_PROFILES, WARMUP_URL
from pokshield.challenge import ChallengeResult
from pokshield.cookiejar import CookieState
from pokshield.protocol import ProtocolError, parse_warmup_payload
from pokshield.upstream import (
    DEMOTE_TTL_S,
    ExecutionResult,
    ProfileHealth,
    Rotator,
    supported_profiles,
)


class FakeClock:
    """Управляемые часы: понижение проверяется без реального сна."""

    def __init__(self, now: float = 1_700_000_000.0) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class WarmupPayloadTest(unittest.TestCase):
    """Проверяет разбор тела POST /v1/warmup."""

    def test_default_url_is_playerok_home(self):
        spec = parse_warmup_payload({})
        self.assertEqual(spec.url, WARMUP_URL)
        self.assertEqual(spec.cookies, ())
        self.assertIsNone(spec.impersonate)

    def test_empty_body_means_default(self):
        self.assertEqual(parse_warmup_payload(None).url, WARMUP_URL)

    def test_url_impersonate_and_cookies(self):
        spec = parse_warmup_payload(
            {
                "url": "https://playerok.com/home",
                "impersonate": "safari",
                "cookies": ["token=abc", "__ddg5=1"],
            },
            default_timeout=12.0,
        )
        self.assertEqual(spec.url, "https://playerok.com/home")
        self.assertEqual(spec.impersonate, "safari")
        self.assertEqual(spec.cookies, ("token=abc", "__ddg5=1"))
        self.assertEqual(spec.timeout_s, 12.0)

    def test_non_http_url_rejected(self):
        with self.assertRaises(ProtocolError) as ctx:
            parse_warmup_payload({"url": "file:///etc/passwd"})
        self.assertEqual(ctx.exception.code, "bad_url")

    def test_bad_impersonate_rejected(self):
        with self.assertRaises(ProtocolError) as ctx:
            parse_warmup_payload({"impersonate": "Chrome 124"})
        self.assertEqual(ctx.exception.code, "bad_impersonate")

    def test_bad_cookies_rejected(self):
        with self.assertRaises(ProtocolError) as ctx:
            parse_warmup_payload({"cookies": "token=1"})
        self.assertEqual(ctx.exception.code, "bad_cookies")

    def test_payload_must_be_object(self):
        with self.assertRaises(ProtocolError):
            parse_warmup_payload(["url"])


class SupportedProfilesTest(unittest.TestCase):
    """Проверяет отбор профилей, которые знает установленный curl_cffi."""

    def test_unknown_profile_is_filtered(self):
        profiles = supported_profiles(("chrome", "netscape99", "chrome999"))
        self.assertIn("chrome", profiles)
        self.assertNotIn("netscape99", profiles)
        self.assertNotIn("chrome999", profiles)

    def test_candidates_order_is_preserved(self):
        self.assertEqual(supported_profiles(("firefox", "chrome")), ["firefox", "chrome"])

    def test_default_list_is_filtered_curated(self):
        profiles = supported_profiles()
        self.assertTrue(profiles, "установленный curl_cffi должен знать хотя бы один профиль")
        self.assertLessEqual(set(profiles), set(CURATED_PROFILES))
        indexes = [CURATED_PROFILES.index(name) for name in profiles]
        self.assertEqual(indexes, sorted(indexes), "порядок курируемого списка должен сохраняться")

    def test_probe_is_used_when_introspection_unavailable(self):
        import pokshield.upstream as upstream

        upstream._filter_supported.cache_clear()
        try:
            with mock.patch.object(upstream, "_known_profiles", return_value=frozenset()):
                with mock.patch.object(
                    upstream, "_probe_profile", side_effect=lambda name: name != "chrome124"
                ):
                    self.assertEqual(
                        upstream.supported_profiles(("chrome", "chrome124")),
                        ["chrome"],
                    )
        finally:
            upstream._filter_supported.cache_clear()

    def test_introspection_result_is_cached(self):
        import pokshield.upstream as upstream

        self.assertIs(upstream._known_profiles(), upstream._known_profiles())


class ProfileHealthTest(unittest.TestCase):
    """Проверяет понижение профиля после двух challenge подряд и восстановление."""

    PROFILES = ("chrome", "chrome124", "chrome120")

    def make(self) -> tuple[ProfileHealth, FakeClock]:
        clock = FakeClock()
        return ProfileHealth(self.PROFILES, clock=clock), clock

    def test_single_challenge_does_not_demote(self):
        health, _ = self.make()
        health.record_challenge("chrome")
        self.assertFalse(health.is_demoted("chrome"))
        self.assertEqual(health.order(), self.PROFILES)
        self.assertEqual(health.snapshot()[0]["challenges"], 1)

    def test_two_challenges_demote_and_move_to_end(self):
        health, _ = self.make()
        health.record_challenge("chrome")
        health.record_challenge("chrome")
        self.assertTrue(health.is_demoted("chrome"))
        self.assertEqual(health.order(), ("chrome124", "chrome120", "chrome"))
        state = {item["profile"]: item for item in health.snapshot()}
        self.assertEqual(state["chrome"]["challenges"], 2)
        self.assertIsNotNone(state["chrome"]["demotedUntil"])
        self.assertIsNone(state["chrome"]["lastOkAt"])

    def test_demotion_expires_after_ttl(self):
        health, clock = self.make()
        health.record_challenge("chrome")
        health.record_challenge("chrome")
        clock.advance(DEMOTE_TTL_S + 1)
        self.assertFalse(health.is_demoted("chrome"))
        self.assertEqual(health.order(), self.PROFILES)
        state = {item["profile"]: item for item in health.snapshot()}
        self.assertIsNone(state["chrome"]["demotedUntil"], "истёкшее понижение не должно светиться в healthz")

    def test_success_clears_challenges_and_demotion(self):
        health, clock = self.make()
        health.record_challenge("chrome")
        health.record_challenge("chrome")
        health.record_ok("chrome")
        self.assertFalse(health.is_demoted("chrome"))
        state = health.snapshot()[0]
        self.assertEqual(state["challenges"], 0)
        self.assertIsNotNone(state["lastOkAt"])
        self.assertIsNone(state["demotedUntil"])
        clock.advance(1)

    def test_unknown_profile_is_ignored(self):
        health, _ = self.make()
        health.record_challenge("netscape99")
        health.record_ok("netscape99")
        self.assertEqual([item["profile"] for item in health.snapshot()], list(self.PROFILES))
        self.assertEqual(health.order(), self.PROFILES)

    def test_rotator_uses_demoted_order(self):
        health, _ = self.make()
        rotator = Rotator(self.PROFILES, health=health)
        self.assertEqual(rotator.plan(), ["chrome", "chrome124", "chrome120"])
        health.record_challenge("chrome")
        health.record_challenge("chrome")
        self.assertEqual(rotator.current, "chrome124", "понижённый профиль не должен быть стартовым")
        self.assertEqual(rotator.plan(), ["chrome124", "chrome120", "chrome"])


class WarmupE2ETest(unittest.TestCase):
    """Проверяет /v1/warmup на настоящем HTTP-сервере sidecar и fake-upstream."""

    def setUp(self):
        self.upstream = support.FakeUpstream()
        self.sidecar = support.SidecarFixture()
        self.addCleanup(self.upstream.close)
        self.addCleanup(self.sidecar.close)

    def test_warmup_collects_ddg_cookies(self):
        status, payload = self.sidecar.post_warmup({"url": self.upstream.url("/warm")})
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertFalse(payload["challenge"])
        self.assertNotIn("challengeKind", payload)
        self.assertEqual(payload["status"], 200)
        self.assertEqual(payload["profile"], "chrome")
        self.assertIsInstance(payload["elapsedMs"], (int, float))

        cookies = payload["cookies"]
        self.assertEqual(cookies["map"]["__ddg1_"], "warm-ddg1")
        self.assertEqual(cookies["map"]["__ddg2_"], "warm-ddg2")
        self.assertEqual(cookies["map"]["__ddg5_"], "warm-ddg5")
        self.assertEqual(cookies["map"]["cf_clearance"], "warm-token")
        self.assertIn("__ddg1_", cookies["updated"])
        self.assertIn("__ddg5_", cookies["updated"])
        self.assertIn("__ddg5_=warm-ddg5", cookies["header"])

        status, health = self.sidecar.healthz()
        self.assertEqual(status, 200)
        self.assertEqual(health["warmups"], 1)
        self.assertIsNotNone(health["warmupAt"])
        self.assertEqual(health["requests"], 0, "прогрев не должен считаться API-запросом")
        self.assertEqual(health["challenges"], 0)

    def test_warmup_requires_token(self):
        status, payload = self.sidecar.post_warmup(
            {"url": self.upstream.url("/warm")}, token=None
        )
        self.assertEqual(status, 401)
        self.assertEqual(payload["error"]["code"], "unauthorized")
        self.assertEqual(self.upstream.hits("/warm"), 0, "без токена upstream трогать нельзя")

    def test_warmup_reports_challenge(self):
        status, payload = self.sidecar.post_warmup({"url": self.upstream.url("/challenge")})
        self.assertEqual(status, 200)
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["challenge"])
        self.assertEqual(payload["challengeKind"], "ddos-guard")
        self.assertEqual(payload["status"], 403)
        self.assertEqual(payload["profile"], "chrome120", "после ротации отдаётся последний ответ")
        self.assertEqual(self.upstream.hits("/challenge"), 3)
        self.assertIn("__ddg7_", payload["cookies"]["map"])
        status, health = self.sidecar.healthz()
        self.assertEqual(health["challenges"], 3)

    def test_warmup_applies_input_cookies(self):
        status, payload = self.sidecar.post_warmup(
            {"url": self.upstream.url("/echo"), "cookies": ["token=probe_invalid"]}
        )
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(
            self.upstream.cookie_header("/echo"),
            "token=probe_invalid",
            "входные cookies должны уйти в upstream",
        )
        self.assertEqual(self.upstream.hits("/echo"), 1)
        self.assertEqual(payload["cookies"]["map"]["token"], "probe_invalid")

    def test_empty_body_means_playerok_home(self):
        captured: dict[str, str] = {}

        def fake_warmup(spec):
            captured["url"] = spec.url
            return ExecutionResult(
                status=200,
                headers={"content-type": "text/html"},
                body=b"<html></html>",
                elapsed_ms=1.0,
                profile="chrome",
                challenge=ChallengeResult(False),
                challenge_attempts=0,
                attempts=1,
                cookies=CookieState(header="", map={}, updated=[]),
            )

        self.sidecar.state.upstream.warmup = fake_warmup
        status, payload = self.sidecar.post_warmup(None)
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(captured["url"], WARMUP_URL)

    def test_bad_payload_rejected(self):
        status, payload = self.sidecar.post_warmup({"url": "file:///etc/passwd"})
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "bad_url")

        status, payload = self.sidecar.post_warmup({"impersonate": "Chrome 124"})
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "bad_impersonate")


if __name__ == "__main__":
    unittest.main()
