"""Тесты ротации профилей impersonate."""

from __future__ import annotations

import unittest

import support  # noqa: F401

from pokshield import DEFAULT_PROFILES
from pokshield.upstream import Rotator


class RotatorTest(unittest.TestCase):
    """Проверяет порядок попыток и запоминание победителя."""

    def test_default_plan_is_first_three_profiles(self):
        rotator = Rotator(DEFAULT_PROFILES)
        self.assertEqual(rotator.current, "chrome")
        self.assertEqual(rotator.plan(), ["chrome", "chrome124", "chrome120"])

    def test_plan_starts_from_explicit_profile(self):
        rotator = Rotator(DEFAULT_PROFILES)
        self.assertEqual(rotator.plan(start="chrome124"), ["chrome124", "chrome120", "safari"])

    def test_plan_wraps_around(self):
        rotator = Rotator(DEFAULT_PROFILES)
        self.assertEqual(rotator.plan(start="safari"), ["safari", "chrome", "chrome124"])

    def test_plan_puts_unknown_profile_first(self):
        rotator = Rotator(DEFAULT_PROFILES)
        self.assertEqual(rotator.plan(start="chrome99"), ["chrome99", "chrome", "chrome124"])

    def test_remember_changes_start(self):
        rotator = Rotator(DEFAULT_PROFILES)
        rotator.remember("chrome120")
        self.assertEqual(rotator.current, "chrome120")
        self.assertEqual(rotator.plan(), ["chrome120", "safari", "chrome"])

    def test_remember_ignores_unknown_profile(self):
        rotator = Rotator(DEFAULT_PROFILES)
        rotator.remember("chrome131")
        self.assertEqual(rotator.current, "chrome")

    def test_attempts_limit(self):
        rotator = Rotator(DEFAULT_PROFILES)
        self.assertEqual(rotator.plan(attempts=1), ["chrome"])
        self.assertEqual(rotator.plan(attempts=0), [])

    def test_empty_profiles_rejected(self):
        with self.assertRaises(ValueError):
            Rotator([])

    def test_chrome131_is_not_in_rotation(self):
        self.assertNotIn("chrome131", DEFAULT_PROFILES)


if __name__ == "__main__":
    unittest.main()
