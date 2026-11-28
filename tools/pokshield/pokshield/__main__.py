"""CLI sidecar: python -m pokshield --port N [--check]."""

from __future__ import annotations

import argparse
import ipaddress
import json
import logging
import os
import platform
import sys
from typing import Any

from . import DEFAULT_PROFILES, TOKEN_ENV, __version__

#: Допустимые уровни логирования (совпадают с ключами logging).
LOG_LEVELS: tuple[str, ...] = ("debug", "info", "warning", "error", "critical")


def _configure_logging(level_name: str) -> None:
    """Настраивает логирование в stderr с единым префиксом."""
    level = getattr(logging, level_name.upper(), logging.INFO)
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)-8s [pokshield] %(message)s",
        datefmt="%H:%M:%S",
        stream=sys.stderr,
    )
    logging.getLogger("pokshield").setLevel(level)


def dependency_report(impersonate: str | None = None) -> tuple[dict[str, Any], int]:
    """
    Проверяет зависимости sidecar и формирует отчёт для `--check`.

    :param impersonate: Профиль, который должен быть доступен, если задан.
    :type impersonate: `str` or `None`

    :return: JSON-совместимый отчёт и код выхода.
    :rtype: `tuple[dict[str, Any], int]`
    """
    report: dict[str, Any] = {
        "ok": False,
        "python": platform.python_version(),
        "curl_cffi": None,
        "profiles": [],
    }
    try:
        import curl_cffi
    except Exception:  # noqa: BLE001 — отчёт должен печататься даже без зависимости
        return report, 1
    report["curl_cffi"] = str(getattr(curl_cffi, "__version__", "unknown"))
    try:
        from .upstream import supported_profiles
    except Exception:  # noqa: BLE001
        return report, 1
    available = supported_profiles()
    report["profiles"] = available
    if not available:
        return report, 1
    if impersonate is not None and impersonate not in available:
        return report, 1
    report["ok"] = True
    return report, 0


def _parse_host(value: str) -> str:
    """
    Проверяет, что sidecar слушает только loopback.

    :param value: Значение `--host`.
    :type value: `str`

    :raises ValueError: если адрес не loopback или не IPv4.
    :return: Нормализованный адрес.
    :rtype: `str`
    """
    host = value.strip()
    if not host or host.lower() in {"localhost", "127.0.0.1"}:
        return "127.0.0.1"
    try:
        address = ipaddress.ip_address(host)
    except ValueError as exc:
        raise ValueError(f"некорректный --host: {value}") from exc
    if address.version != 4 or not address.is_loopback:
        raise ValueError("sidecar слушает только loopback: используйте --host 127.0.0.1")
    return str(address)


def build_parser() -> argparse.ArgumentParser:
    """Собирает CLI-парсер sidecar."""
    parser = argparse.ArgumentParser(
        prog="python -m pokshield",
        description="Локальный HTTP-sidecar на curl_cffi: запросы с отпечатком браузера.",
        epilog=f"Токен берётся из переменной окружения {TOKEN_ENV}.",
    )
    parser.add_argument("--port", type=int, default=None, help="порт HTTP-сервера (0 — выбрать свободный)")
    parser.add_argument("--host", default="127.0.0.1", help="адрес прослушивания, только loopback")
    parser.add_argument("--impersonate", default=None, help=f"стартовый профиль (по умолчанию {DEFAULT_PROFILES[0]})")
    parser.add_argument("--proxy", default=None, help="прокси для upstream-запросов, например http://127.0.0.1:8080")
    parser.add_argument("--timeout", type=float, default=30.0, help="таймаут upstream-запроса, секунд")
    parser.add_argument("--log-level", default="info", choices=LOG_LEVELS, help="уровень логирования")
    parser.add_argument("--check", action="store_true", help="проверить зависимости и выйти")
    return parser


def main(argv: list[str] | None = None) -> int:
    """
    Точка входа sidecar.

    :param argv: Аргументы командной строки без имени программы.
    :type argv: `list[str]` or `None`

    :return: Код выхода.
    :rtype: `int`
    """
    parser = build_parser()
    args = parser.parse_args(argv)
    _configure_logging(args.log_level)
    log = logging.getLogger("pokshield")

    if args.check:
        report, code = dependency_report(args.impersonate)
        print(json.dumps(report, ensure_ascii=False))
        return code

    if args.port is None:
        log.error("не указан --port; пример: python -m pokshield --port 8790")
        return 2
    if not 0 <= args.port <= 65535:
        log.error("некорректный --port: %s", args.port)
        return 2
    if args.timeout <= 0:
        log.error("--timeout должен быть больше нуля")
        return 2
    token = os.environ.get(TOKEN_ENV, "").strip()
    if not token:
        log.warning(
            "%s не задан: sidecar запустится, но все запросы к /v1/* будут отклонены (401)",
            TOKEN_ENV,
        )
    try:
        host = _parse_host(args.host)
    except ValueError as exc:
        log.error("%s", exc)
        return 2

    try:
        from .server import Settings, serve
    except Exception as exc:  # noqa: BLE001 — понятная ошибка вместо трейсбека
        log.error("не удалось запустить sidecar (проверьте curl_cffi): %s", exc)
        log.error("установка: python -m pip install -r requirements.txt; диагностика: python -m pokshield --check")
        return 2

    if args.impersonate is not None:
        from .upstream import supported_profiles

        available = supported_profiles()
        if available and args.impersonate not in available:
            log.error(
                "профиль %s не поддерживается установленным curl_cffi; доступны: %s",
                args.impersonate,
                ", ".join(available),
            )
            return 2

    settings = Settings(
        port=args.port,
        host=host,
        impersonate=args.impersonate,
        proxy=args.proxy,
        timeout=args.timeout,
        log_level=args.log_level,
        token=token,
    )
    log.debug("pokshield %s стартует: порт=%s, хост=%s", __version__, args.port, host)
    try:
        return serve(settings)
    except ValueError as exc:
        log.error("%s", exc)
        return 2
    except OSError as exc:
        log.error("не удалось запустить HTTP-сервер на %s:%s: %s", host, args.port, exc)
        return 2


if __name__ == "__main__":
    sys.exit(main())
