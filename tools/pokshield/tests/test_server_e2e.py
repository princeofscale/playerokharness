"""E2E-тесты sidecar: настоящий HTTP-сервер против fake-upstream на loopback."""

from __future__ import annotations

import json
import unittest

import support

from pokshield.upstream import supported_profiles


class SidecarE2ETest(unittest.TestCase):
    """Проверяет протокол /healthz и /v1/request целиком."""

    def setUp(self):
        self.upstream = support.FakeUpstream()
        self.sidecar = support.SidecarFixture()
        self.addCleanup(self.upstream.close)
        self.addCleanup(self.sidecar.close)

    def post_ok(self, payload, **kwargs):
        return self.sidecar.post_request(payload, **kwargs)

    def test_healthz_does_not_require_token(self):
        status, payload = self.sidecar.healthz()
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["service"], "pokshield")
        self.assertIsInstance(payload["version"], str)
        self.assertTrue(payload["python"].startswith("3."))
        self.assertEqual(payload["curl_cffi"], "0.13.0")
        self.assertEqual(payload["impersonate"], "chrome")
        self.assertEqual(payload["profiles"], supported_profiles())
        self.assertEqual(payload["requests"], 0)
        self.assertEqual(payload["challenges"], 0)
        self.assertIsNone(payload["lastError"])

    def test_request_requires_token(self):
        status, payload = self.post_ok({"url": self.upstream.url("/ok")}, token=None)
        self.assertEqual(status, 401)
        self.assertEqual(payload["error"]["code"], "unauthorized")

        status, payload = self.post_ok({"url": self.upstream.url("/ok")}, token="wrong")
        self.assertEqual(status, 401)
        self.assertEqual(payload["error"]["code"], "unauthorized")

    def test_simple_request(self):
        status, payload = self.post_ok(
            {"method": "POST", "url": self.upstream.url("/ok"), "headers": {"accept": "application/json"}}
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["status"], 200)
        self.assertFalse(payload["challenge"])
        self.assertNotIn("challengeKind", payload)
        self.assertEqual(payload["headers"]["x-custom-header"], "Value")
        self.assertEqual(payload["headers"]["content-type"], "application/json; charset=utf-8")
        self.assertEqual(json.loads(payload["bodyText"]), {"data": {"viewer": None}})
        self.assertEqual(payload["impersonate"], "chrome")
        self.assertIsInstance(payload["elapsedMs"], (int, float))
        self.assertEqual(sorted(payload["cookies"]["updated"]), ["__ddg5", "cf_clearance"])
        self.assertEqual(payload["cookies"]["map"]["cf_clearance"], "fresh-token")
        self.assertEqual(payload["cookies"]["map"]["__ddg5"], "rotated")

    def test_request_forwards_input_cookies(self):
        status, payload = self.post_ok(
            {
                "method": "POST",
                "url": self.upstream.url("/echo"),
                "bodyText": '{"query":"viewer"}',
                "cookies": ["token=probe_invalid"],
            }
        )
        self.assertEqual(status, 200)
        echo = json.loads(payload["bodyText"])
        self.assertEqual(echo["method"], "POST")
        self.assertEqual(echo["headers"]["cookie"], "token=probe_invalid")
        self.assertIn("token=probe_invalid", payload["cookies"]["header"])
        self.assertEqual(payload["cookies"]["map"]["token"], "probe_invalid")
        self.assertEqual(payload["cookies"]["updated"], [])

    def test_request_keeps_headers_and_body(self):
        body = '{"operationName":"viewer"}'
        status, payload = self.post_ok(
            {
                "method": "POST",
                "url": self.upstream.url("/echo"),
                "headers": {"content-type": "application/json", "x-test": "1"},
                "bodyText": body,
            }
        )
        self.assertEqual(status, 200)
        echo = json.loads(payload["bodyText"])
        self.assertEqual(echo["headers"]["x-test"], "1")
        self.assertEqual(echo["headers"]["content-type"], "application/json")
        self.assertEqual(__import__("base64").b64decode(echo["bodyBase64"]), body.encode("utf-8"))

    def test_outgoing_request_has_browser_fingerprint(self):
        status, payload = self.post_ok({"url": self.upstream.url("/echo")})
        self.assertEqual(status, 200)
        echo = json.loads(payload["bodyText"])
        self.assertIn("Chrome/", echo["headers"]["user-agent"])
        self.assertIn("sec-ch-ua", echo["headers"])
        self.assertIn("accept-encoding", echo["headers"])

    def test_challenge_triggers_rotation_and_sticks(self):
        self.upstream.quarantine(1)
        status, payload = self.post_ok({"url": self.upstream.url("/sticky")})
        self.assertEqual(status, 200)
        self.assertTrue(payload["challenge"] is False)
        self.assertEqual(payload["impersonate"], "chrome124")
        self.assertEqual(payload["status"], 200)
        self.assertEqual(self.upstream.hits("/sticky"), 2)

        status, health = self.sidecar.healthz()
        self.assertEqual(health["impersonate"], "chrome124")
        self.assertEqual(health["requests"], 1)
        self.assertEqual(health["challenges"], 1)

        status, payload = self.post_ok({"url": self.upstream.url("/sticky")})
        self.assertEqual(status, 200)
        self.assertEqual(payload["impersonate"], "chrome124")
        self.assertEqual(self.upstream.hits("/sticky"), 3)
        status, health = self.sidecar.healthz()
        self.assertEqual(health["challenges"], 1)
        self.assertEqual(health["requests"], 2)

    def test_challenge_after_three_attempts_is_reported(self):
        self.upstream.quarantine(10)
        status, payload = self.post_ok({"url": self.upstream.url("/sticky")})
        self.assertEqual(status, 200)
        self.assertTrue(payload["challenge"])
        self.assertEqual(payload["challengeKind"], "ddos-guard")
        self.assertEqual(payload["status"], 403)
        self.assertEqual(payload["impersonate"], "chrome120")
        self.assertEqual(self.upstream.hits("/sticky"), 3)

        status, health = self.sidecar.healthz()
        self.assertEqual(health["challenges"], 3)
        self.assertEqual(health["impersonate"], "chrome", "неудачные попытки не должны менять победителя")

    def test_without_token_all_v1_rejected(self):
        sidecar = support.SidecarFixture(token="")
        self.addCleanup(sidecar.close)
        status, payload = sidecar.post_request({"url": self.upstream.url("/ok")}, token=None)
        self.assertEqual(status, 401)
        self.assertEqual(payload["error"]["code"], "unauthorized")
        self.assertIn("PKSHIELD_TOKEN", payload["error"]["message"])
        status, health = sidecar.healthz()
        self.assertEqual(status, 200, "/healthz должен работать без токена")

    def test_bad_url_rejected(self):
        status, payload = self.post_ok({"url": "file:///etc/passwd"})
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "bad_url")

    def test_bad_json_rejected(self):
        status, payload = self.sidecar.raw(
            "POST",
            "/v1/request",
            body=b"{not json",
            headers={"content-type": "application/json", "x-pokshield-token": self.sidecar.token},
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "bad_json")

    def test_unknown_routes(self):
        status, payload = self.sidecar.raw("GET", "/nope")
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "not_found")

        status, _ = self.sidecar.raw("GET", "/v1/nope")
        self.assertEqual(status, 401, "все /v1/* требуют токен")

        status, payload = self.sidecar.raw(
            "GET", "/v1/nope", headers={"x-pokshield-token": self.sidecar.token}
        )
        self.assertEqual(status, 404)

        status, payload = self.sidecar.raw(
            "POST", "/healthz", body=b"{}",
            headers={"content-type": "application/json", "x-pokshield-token": self.sidecar.token},
        )
        self.assertEqual(status, 405)

    def test_upstream_unavailable(self):
        status, payload = self.post_ok({"url": f"http://127.0.0.1:{support.dead_port()}/graphql"})
        self.assertEqual(status, 502)
        self.assertEqual(payload["error"]["code"], "upstream_unavailable")
        status, health = self.sidecar.healthz()
        self.assertIsNotNone(health["lastError"])

    def test_response_too_large(self):
        sidecar = support.SidecarFixture(max_body_bytes=512)
        self.addCleanup(sidecar.close)
        status, payload = sidecar.post_request({"url": self.upstream.url("/big")})
        self.assertEqual(status, 502)
        self.assertEqual(payload["error"]["code"], "response_too_large")

    def test_request_body_too_large(self):
        sidecar = support.SidecarFixture(max_body_bytes=64)
        self.addCleanup(sidecar.close)
        status, payload = sidecar.post_request(
            {"url": self.upstream.url("/echo"), "bodyText": "x" * 128}
        )
        self.assertEqual(status, 413)
        self.assertEqual(payload["error"]["code"], "body_too_large")

    def test_redirect_to_forbidden_host_rejected(self):
        status, payload = self.post_ok({"url": self.upstream.url("/redirect-ssrf")})
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"]["code"], "forbidden_redirect")


if __name__ == "__main__":
    unittest.main()
