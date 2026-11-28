"""Тесты классификатора антибот-проверок."""

from __future__ import annotations

import unittest

import support  # noqa: F401 — добавляет корень пакета в sys.path

from pokshield.challenge import classify_challenge


class ChallengeClassifierTest(unittest.TestCase):
    """Проверяет маркеры DDoS-Guard, Cloudflare и HTML-эвристику."""

    def classify(self, body: bytes, *, status: int = 200, headers: dict[str, str] | None = None,
                 content_type: str | None = None):
        return classify_challenge(status=status, headers=headers or {}, body=body, content_type=content_type)

    def test_json_response_is_not_challenge(self):
        result = self.classify(
            b'{"data":{"viewer":null}}',
            headers={"content-type": "application/json"},
            content_type="application/json; charset=utf-8",
        )
        self.assertFalse(result.detected)
        self.assertIsNone(result.kind)

    def test_ddos_guard_server_header_alone_is_not_challenge(self):
        # Живой замер: server: ddos-guard стоит и на успешных 200 PlayerOK.
        result = self.classify(
            b'{"data":{"viewer":null}}',
            headers={"server": "ddos-guard", "content-type": "application/json"},
            content_type="application/json",
        )
        self.assertFalse(result.detected)

    def test_ddos_guard_js_challenge_marker(self):
        body = b'<html><head><title>DDoS-Guard</title></head><body><script defer src="/.well-known/ddos-guard/js-challenge/index.js"></script></body></html>'
        result = self.classify(body, status=403, content_type="text/html; charset=UTF-8")
        self.assertTrue(result.detected)
        self.assertEqual(result.kind, "ddos-guard")

    def test_ddos_guard_vendor_word_is_enough(self):
        result = self.classify(b"<html><body>DDoS-Guard protection</body></html>", status=403)
        self.assertTrue(result.detected)
        self.assertEqual(result.kind, "ddos-guard")

    def test_cloudflare_just_a_moment(self):
        result = self.classify(b"<html><title>Just a moment...</title></html>", status=403)
        self.assertTrue(result.detected)
        self.assertEqual(result.kind, "cloudflare")

    def test_cloudflare_cf_chl_opt(self):
        result = self.classify(b"<script>window._cf_chl_opt={cvId:'3'}</script>", status=403)
        self.assertTrue(result.detected)
        self.assertEqual(result.kind, "cloudflare")

    def test_cloudflare_cf_browser_verification(self):
        result = self.classify(b"<html><body>cf-browser-verification</body></html>", status=403)
        self.assertTrue(result.detected)
        self.assertEqual(result.kind, "cloudflare")

    def test_cloudflare_enable_javascript_and_cookies(self):
        result = self.classify(b"Enable JavaScript and cookies to continue", status=403)
        self.assertTrue(result.detected)
        self.assertEqual(result.kind, "cloudflare")

    def test_cloudflare_checking_browser_before_accessing(self):
        result = self.classify(b"Checking your browser before accessing playerok.com", status=503)
        self.assertTrue(result.detected)
        self.assertEqual(result.kind, "cloudflare")

    def test_generic_checking_browser_is_unknown(self):
        result = self.classify(b"<html><body>Checking your browser</body></html>", status=403)
        self.assertTrue(result.detected)
        self.assertEqual(result.kind, "unknown")

    def test_cloudflare_mitigated_header(self):
        result = self.classify(
            b"<html><body>challenge</body></html>",
            status=403,
            headers={"cf-mitigated": "challenge"},
        )
        self.assertTrue(result.detected)
        self.assertEqual(result.kind, "cloudflare")

    def test_html_page_instead_of_json_is_unknown_challenge(self):
        result = self.classify(
            b"<!doctype html><html><head><title>Access denied</title></head><body>403</body></html>",
            status=403,
            content_type="text/html",
        )
        self.assertTrue(result.detected)
        self.assertEqual(result.kind, "unknown")

    def test_json_error_is_not_challenge(self):
        result = self.classify(
            b'{"errors":[{"message":"forbidden"}]}',
            status=403,
            content_type="application/json",
        )
        self.assertFalse(result.detected)

    def test_json_mentioning_vendor_is_not_challenge(self):
        result = self.classify(
            b'{"error":"blocked by DDoS-Guard"}',
            status=200,
            content_type="application/json",
        )
        self.assertFalse(result.detected)

    def test_html_200_is_not_challenge(self):
        result = self.classify(
            b"<!doctype html><html><body>Dashboard</body></html>",
            status=200,
            content_type="text/html",
        )
        self.assertFalse(result.detected)

    def test_empty_body_is_not_challenge(self):
        result = self.classify(b"", status=503)
        self.assertFalse(result.detected)


if __name__ == "__main__":
    unittest.main()
