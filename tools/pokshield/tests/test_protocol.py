"""Тесты валидации JSON-протокола."""

from __future__ import annotations

import base64
import unittest

import support  # noqa: F401

from pokshield.protocol import (
    ProtocolError,
    describe_target,
    encode_body,
    lowercase_headers,
    parse_request_payload,
)


class ParseRequestPayloadTest(unittest.TestCase):
    """Проверяет нормализацию и отказы протокола."""

    def parse(self, payload, **kwargs):
        return parse_request_payload(payload, default_timeout=12.0, **kwargs)

    def test_minimal_request(self):
        spec = self.parse({"url": "https://playerok.com/graphql"})
        self.assertEqual(spec.method, "GET")
        self.assertIsNone(spec.body)
        self.assertEqual(spec.timeout_s, 12.0)
        self.assertEqual(spec.headers, {})
        self.assertEqual(spec.cookies, ())

    def test_method_is_normalized(self):
        spec = self.parse({"method": "post", "url": "https://playerok.com/graphql"})
        self.assertEqual(spec.method, "POST")

    def test_unsupported_method_rejected(self):
        with self.assertRaises(ProtocolError) as ctx:
            self.parse({"method": "TRACE", "url": "https://playerok.com/"})
        self.assertEqual(ctx.exception.code, "bad_method")

    def test_non_http_scheme_rejected(self):
        with self.assertRaises(ProtocolError) as ctx:
            self.parse({"url": "file:///etc/passwd"})
        self.assertEqual(ctx.exception.code, "bad_url")

    def test_relative_url_rejected(self):
        with self.assertRaises(ProtocolError) as ctx:
            self.parse({"url": "/graphql"})
        self.assertEqual(ctx.exception.code, "bad_url")

    def test_url_without_host_rejected(self):
        with self.assertRaises(ProtocolError) as ctx:
            self.parse({"url": "https:///graphql"})
        self.assertEqual(ctx.exception.code, "bad_url")

    def test_body_text_is_utf8(self):
        spec = self.parse({"url": "https://playerok.com/", "bodyText": "привет"})
        self.assertEqual(spec.body, "привет".encode("utf-8"))

    def test_body_base64(self):
        encoded = base64.b64encode(b"\x00\x01binary").decode("ascii")
        spec = self.parse({"url": "https://playerok.com/", "bodyBase64": encoded})
        self.assertEqual(spec.body, b"\x00\x01binary")

    def test_invalid_base64_rejected(self):
        with self.assertRaises(ProtocolError) as ctx:
            self.parse({"url": "https://playerok.com/", "bodyBase64": "not-base64!!"})
        self.assertEqual(ctx.exception.code, "bad_body")

    def test_ambiguous_body_rejected(self):
        with self.assertRaises(ProtocolError) as ctx:
            self.parse({"url": "https://playerok.com/", "bodyText": "{}", "bodyBase64": "e30="})
        self.assertEqual(ctx.exception.code, "ambiguous_body")

    def test_body_too_large(self):
        with self.assertRaises(ProtocolError) as ctx:
            self.parse({"url": "https://playerok.com/", "bodyText": "x" * 32}, max_body_bytes=16)
        self.assertEqual(ctx.exception.status, 413)
        self.assertEqual(ctx.exception.code, "body_too_large")

    def test_header_injection_rejected(self):
        with self.assertRaises(ProtocolError) as ctx:
            self.parse({"url": "https://playerok.com/", "headers": {"x-test": "a\r\nB: c"}})
        self.assertEqual(ctx.exception.code, "bad_headers")

    def test_too_many_headers_rejected(self):
        headers = {f"x-{index}": "1" for index in range(101)}
        with self.assertRaises(ProtocolError) as ctx:
            self.parse({"url": "https://playerok.com/", "headers": headers})
        self.assertEqual(ctx.exception.code, "bad_headers")

    def test_timeout_override(self):
        spec = self.parse({"url": "https://playerok.com/", "timeoutMs": 2500})
        self.assertEqual(spec.timeout_s, 2.5)

    def test_bad_timeouts_rejected(self):
        for value in (0, -1, True, "1000", 400000):
            with self.subTest(value=value), self.assertRaises(ProtocolError) as ctx:
                self.parse({"url": "https://playerok.com/", "timeoutMs": value})
            self.assertEqual(ctx.exception.code, "bad_timeout")

    def test_impersonate_validation(self):
        spec = self.parse({"url": "https://playerok.com/", "impersonate": "chrome124"})
        self.assertEqual(spec.impersonate, "chrome124")
        with self.assertRaises(ProtocolError) as ctx:
            self.parse({"url": "https://playerok.com/", "impersonate": "Chrome 124"})
        self.assertEqual(ctx.exception.code, "bad_impersonate")

    def test_cookies_must_be_list_of_strings(self):
        with self.assertRaises(ProtocolError) as ctx:
            self.parse({"url": "https://playerok.com/", "cookies": "token=1"})
        self.assertEqual(ctx.exception.code, "bad_cookies")
        with self.assertRaises(ProtocolError):
            self.parse({"url": "https://playerok.com/", "cookies": [1]})

    def test_payload_must_be_object(self):
        with self.assertRaises(ProtocolError):
            self.parse(["url"])

    def test_ssrf_targets_rejected_by_default_allowlist(self):
        for target in (
            "http://127.0.0.1:8787/api/status",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/admin",
            "http://[::1]:8080/",
            "https://evil.example.com/hook",
        ):
            with self.subTest(target=target), self.assertRaises(ProtocolError) as ctx:
                self.parse({"url": target})
            self.assertEqual(ctx.exception.status, 403)
            self.assertEqual(ctx.exception.code, "forbidden_target")

    def test_playerok_subdomains_allowed(self):
        for target in (
            "https://playerok.com/graphql",
            "https://sapi.playerok.com/auth/v1/auth/refresh",
        ):
            spec = self.parse({"url": target})
            self.assertEqual(spec.url, target)


class BodyAndHeaderHelpersTest(unittest.TestCase):
    """Проверяет сборку ответных полей."""

    def test_encode_body_text_and_base64(self):
        encoded = encode_body("привет".encode("utf-8"))
        self.assertEqual(encoded["bodyText"], "привет")
        self.assertEqual(base64.b64decode(encoded["bodyBase64"]), "привет".encode("utf-8"))

    def test_encode_body_binary_has_only_base64(self):
        encoded = encode_body(b"\xff\xfe")
        self.assertNotIn("bodyText", encoded)
        self.assertEqual(base64.b64decode(encoded["bodyBase64"]), b"\xff\xfe")

    def test_lowercase_headers_joins_duplicates(self):
        headers = lowercase_headers([("Content-Type", "application/json"), ("X-Dup", "a"), ("X-Dup", "b")])
        self.assertEqual(headers["content-type"], "application/json")
        self.assertEqual(headers["x-dup"], "a, b")

    def test_describe_target_drops_query(self):
        self.assertEqual(
            describe_target("https://playerok.com/graphql?token=secret"),
            "https://playerok.com/graphql",
        )


if __name__ == "__main__":
    unittest.main()
