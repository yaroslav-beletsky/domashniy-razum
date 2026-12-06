"""Куда интеграции можно ходить. Без Home Assistant, чтобы это проверяли тесты."""

from __future__ import annotations

import ipaddress
import re
import ssl

DEFAULT_SUBNET = "192.168.88"
DEFAULT_PORT = 4120
_PEM_BODY = re.compile(
    r"-----BEGIN CERTIFICATE-----(.*?)-----END CERTIFICATE-----",
    re.DOTALL,
)


def bridge_target(host: str, port: int, *, subnet: str = DEFAULT_SUBNET, allow_hosts: tuple[str, ...] = ()) -> str | None:
    """IPv4 домашней /24 или имя из списка. Порт фиксированный, путь не принимается."""
    name = str(host or "").strip().lower()
    if not name or any(ch in name for ch in "/:@\\ \t"):
        return None
    if int(port) != DEFAULT_PORT:
        return None
    allowed = {item.strip().lower() for item in allow_hosts if item.strip()}
    if name in allowed:
        return name
    try:
        ip = ipaddress.IPv4Address(name)
    except ipaddress.AddressValueError:
        return None
    network = ipaddress.ip_network(f"{subnet}.0/24")
    if ip not in network or ip == network.network_address or ip == network.broadcast_address:
        return None
    return str(ip)


def pinned_ca(pem: str) -> str | None:
    """PEM с переносами, одной строкой или с лишними пробелами.

    Однострочное поле формы выбрасывает переводы строк. Тело между маркерами
    собирается заново по 64 символа. Пустой, без END и нечитаемый — None.
    Системные CA вместо него не подставляются.
    """
    text = str(pem or "")
    if len(text) > 16_384:
        return None
    match = _PEM_BODY.search(text)
    if match is None:
        return None
    body = re.sub(r"\s+", "", match.group(1))
    if not body or not re.fullmatch(r"[A-Za-z0-9+/=]+", body):
        return None
    lines = [body[i : i + 64] for i in range(0, len(body), 64)]
    normalized = "-----BEGIN CERTIFICATE-----\n" + "\n".join(lines) + "\n-----END CERTIFICATE-----\n"
    try:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_verify_locations(cadata=normalized)
    except ssl.SSLError:
        return None
    return normalized
