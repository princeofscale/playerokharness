"""Тесты cookie-моста между клиентом и сессией curl_cffi."""

from __future__ import annotations

import unittest

import curl_cffi

import support  # noqa: F401

from pokshield.cookiejar import CookieBridge, cookie_matches_host, parse_cookie_items


class ParseCookieItemsTest(unittest.TestCase):
    """Проверяет разбор поля cookies от клиента."""

    def test_simple_pairs(self):
        self.assertEqual(
            parse_cookie_items(["token=abc", "a=1"]),
            [("token", "abc"), ("a", "1")],
        )

    def test_whole_cookie_header(self):
        self.assertEqual(
            parse_cookie_items(["token=abc; __ddg8_=xyz"]),
            [("token", "abc"), ("__ddg8_", "xyz")],
        )

    def test_quoted_value(self):
        self.assertEqual(parse_cookie_items(['a="b c"']), [("a", "b c")])

    def test_skips_broken_items(self):
        self.assertEqual(parse_cookie_items(["", "noequals", "=value", "a=1;"]), [("a", "1")])

    def test_skips_invalid_names(self):
        self.assertEqual(parse_cookie_items(["a b=1", "ok=2"]), [("ok", "2")])

    def test_first_value_wins(self):
        self.assertEqual(parse_cookie_items(["a=1", "a=2"]), [("a", "1")])


class CookieHostMatchTest(unittest.TestCase):
    """Проверяет сопоставление домена cookie с хостом."""

    def test_exact_host(self):
        self.assertTrue(cookie_matches_host("playerok.com", "playerok.com"))

    def test_leading_dot_matches_subdomain(self):
        self.assertTrue(cookie_matches_host(".playerok.com", "www.playerok.com"))

    def test_unscoped_cookie_matches_any_host(self):
        self.assertTrue(cookie_matches_host("", "playerok.com"))

    def test_other_domain_does_not_match(self):
        self.assertFalse(cookie_matches_host("example.org", "playerok.com"))
        self.assertFalse(cookie_matches_host("playerok.com", "notplayerok.com"))


class CookieBridgeTest(unittest.TestCase):
    """Проверяет применение cookies к сессии и выгрузку её состоянии."""

    HOST = "playerok.com"

    def setUp(self):
        self.session = curl_cffi.Session(impersonate="chrome", timeout=5)
        self.bridge = CookieBridge()

    def tearDown(self):
        self.session.close()

    def test_apply_puts_cookies_into_session(self):
        self.bridge.apply(self.session, self.HOST, ["token=abc", "auid=42"])
        self.assertEqual(self.bridge.snapshot(self.session, self.HOST), {"auid": "42", "token": "abc"})

    def test_snapshot_is_scoped_to_host(self):
        self.bridge.apply(self.session, self.HOST, ["token=abc"])
        self.session.cookies.set("foreign", "secret", domain="example.org", path="/")
        self.assertEqual(self.bridge.snapshot(self.session, self.HOST), {"token": "abc"})

    def test_collect_reports_changed_names(self):
        self.bridge.apply(self.session, self.HOST, ["token=abc"])
        before = self.bridge.snapshot(self.session, self.HOST)
        self.session.cookies.set("cf_clearance", "fresh", domain=self.HOST, path="/")
        state = self.bridge.collect(self.session, self.HOST, before)
        self.assertEqual(state.updated, ["cf_clearance"])
        self.assertEqual(state.map["cf_clearance"], "fresh")
        self.assertEqual(state.header, "cf_clearance=fresh; token=abc")
        self.assertEqual(state.updated, ["cf_clearance"])

    def test_collect_reports_removed_names(self):
        before = {"gone": "1"}
        state = self.bridge.collect(self.session, self.HOST, before)
        self.assertEqual(state.updated, ["gone"])
        self.assertEqual(state.header, "")

    def test_collect_without_changes(self):
        self.bridge.apply(self.session, self.HOST, ["token=abc"])
        before = self.bridge.snapshot(self.session, self.HOST)
        state = self.bridge.collect(self.session, self.HOST, before)
        self.assertEqual(state.updated, [])
        self.assertEqual(state.header, "token=abc")


if __name__ == "__main__":
    unittest.main()
