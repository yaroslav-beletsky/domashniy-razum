"""One direct request over pinned internal TLS; no resolver, proxy or fallback."""

import asyncio
import hashlib
import ipaddress
import json
import os
import re
import ssl
import stat
import time

NAME = "local-fregat-dialogue-fixture.local.hass.io"
PORT = 9443
BRIDGE = ipaddress.IPv4Network("172.30.32.0/23")
APP_IPS = ipaddress.IPv4Network("172.30.33.0/24")
LAN = ipaddress.IPv4Network("192.168.88.0/24")
STATIONS = {1: "192.168.88.48-5555", 2: "192.168.88.79-5555", 10: "192.168.88.27-5555"}
RAM_DIR = "/run/fregat-dialogue-fixture"
PRIVATE = "core-reader.pem"  # cert + key, bound only to Core; no shared directories
SERVER = "app-server.pem"  # public certificate, in same protected mount
MAX_TTL = 25_000
MAX_BODY = 1024
ID = re.compile(r"[a-zA-Z0-9_-]{1,64}\Z")
PEM = re.compile(rb"-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*\Z")


def load_config(raw):
    if not isinstance(raw, dict) or set(raw) != {"app_ip", "server_sha256", "lan_peer", "stations"}:
        raise ValueError
    app_ip = ipaddress.IPv4Address(raw["app_ip"])
    if app_ip not in APP_IPS or str(app_ip) != raw["app_ip"] or app_ip == BRIDGE.broadcast_address:
        raise ValueError
    cidr = ipaddress.IPv4Network(raw["lan_peer"], strict=True)
    peer = cidr.network_address
    if cidr.prefixlen != 32 or raw["lan_peer"] != f"{peer}/32" or peer not in LAN or peer in {LAN.network_address, LAN.broadcast_address}:
        raise ValueError
    pin = raw["server_sha256"]
    if not isinstance(pin, str) or re.fullmatch(r"[a-f0-9]{64}", pin) is None:
        raise ValueError
    bindings = raw["stations"]
    if (not isinstance(bindings, dict) or any(type(i) is not int for i in bindings)
            or set(bindings) != set(STATIONS)):
        raise ValueError
    result = {}
    for station, item in bindings.items():
        if not isinstance(item, dict) or set(item) != {"entry_id", "subentry_id"}:
            raise ValueError
        pair = tuple(item[k] for k in ("entry_id", "subentry_id"))
        if not all(isinstance(part, str) and ID.fullmatch(part) for part in pair):
            raise ValueError
        result[station] = pair
    if len(set(result.values())) != len(STATIONS):
        raise ValueError
    return str(app_ip), pin, str(peer), result


def check_ram_mount(fd):
    # Bind the mount test to the opened directory, not just a path or statfs.
    with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as info:
        mount_id = next((line.split()[1] for line in info if line.startswith("mnt_id:")), None)
    with open("/proc/self/mountinfo", encoding="utf-8") as info:
        for line in info:
            left, right = line.rstrip().split(" - ", 1)
            fields = left.split()
            if fields[0] == mount_id and fields[4] == RAM_DIR and right.split()[0] == "tmpfs" and "ro" in fields[5].split(","):
                return
    raise ValueError


def check_file(fd, mode):
    s = os.fstat(fd)
    if (not stat.S_ISREG(s.st_mode) or stat.S_IMODE(s.st_mode) != mode
            or s.st_nlink != 1 or s.st_uid != os.geteuid() or not 1 <= s.st_size <= 16_384):
        raise ValueError


def context_for(cert, reader, pin):
    if not PEM.fullmatch(cert) or hashlib.sha256(ssl.PEM_cert_to_DER_cert(cert.decode("ascii"))).hexdigest() != pin:
        raise ValueError
    # No system trust. Trust exactly the nominated cert and require SAN, EKU and validity.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = ssl.TLSVersion.TLSv1_3
    context.hostname_checks_common_name = False
    context.options |= ssl.OP_NO_TICKET
    context.set_alpn_protocols(["http/1.1"])
    context.load_verify_locations(cadata=cert.decode("ascii"))
    context.load_cert_chain(reader, password=b"")
    return context


def load_context(pin):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
    directory = os.open(RAM_DIR, flags | os.O_DIRECTORY)
    try:
        meta = os.fstat(directory)
        if stat.S_IMODE(meta.st_mode) != 0o700 or meta.st_uid != os.geteuid():
            raise ValueError
        check_ram_mount(directory)
        # A non-regular file must not block opening before fstat.
        cert_fd = os.open(SERVER, flags | os.O_NONBLOCK, dir_fd=directory)
        try:
            check_file(cert_fd, 0o400)
            cert = os.read(cert_fd, 16_385)
        finally:
            os.close(cert_fd)
        key_fd = os.open(PRIVATE, flags | os.O_NONBLOCK, dir_fd=directory)
        try:
            check_file(key_fd, 0o400)
            # Use the verified, still-open descriptor rather than re-opening an untrusted path.
            return context_for(cert, f"/proc/self/fd/{key_fd}", pin)
        finally:
            os.close(key_fd)
    finally:
        os.close(directory)


def decode(raw, station, elapsed):
    def fields(pairs):
        doc = dict(pairs)
        if len(doc) != len(pairs):
            raise ValueError
        return doc

    doc = json.loads(raw, object_pairs_hook=fields)
    if doc is None:
        return None
    if (not isinstance(doc, dict) or set(doc) != {"station_id", "ttl_ms", "heard", "speech"}
            or type(doc["station_id"]) is not int or doc["station_id"] != station
            or type(doc["ttl_ms"]) is not int or not 1 <= doc["ttl_ms"] <= MAX_TTL
            or any(not isinstance(doc[key], str) or not 1 <= len(doc[key]) <= 200
                   or any(ord(char) < 32 or 0xD800 <= ord(char) <= 0xDFFF for char in doc[key])
                   for key in ("heard", "speech"))):
        raise ValueError
    doc["ttl_ms"] -= elapsed
    return doc if doc["ttl_ms"] > 0 else None


async def fetch(app_ip, pin, context, station):
    if type(station) is not int or station not in STATIONS or ipaddress.IPv4Address(app_ip) not in APP_IPS:
        raise ValueError
    start = time.monotonic()
    writer = None
    try:
        async with asyncio.timeout(2):
            reader, writer = await asyncio.open_connection(
                app_ip, PORT, ssl=context, server_hostname=NAME, limit=2048,
                ssl_handshake_timeout=1, ssl_shutdown_timeout=1,
            )
            tls = writer.get_extra_info("ssl_object")
            if (tls is None or tls.version() != "TLSv1.3" or tls.selected_alpn_protocol() != "http/1.1"
                    or hashlib.sha256(tls.getpeercert(binary_form=True)).hexdigest() != pin):
                raise ValueError
            writer.write(f"GET /v1/fixture/{station} HTTP/1.1\r\nHost: {NAME}:{PORT}\r\nConnection: close\r\n\r\n".encode("ascii"))
            await writer.drain()
            if await reader.readuntil(b"\r\n") != b"HTTP/1.1 200 OK\r\n":
                raise ValueError
            lines = (await reader.readuntil(b"\r\n\r\n"))[:-4].split(b"\r\n")
            headers = {}
            for line in lines:
                key, value = line.split(b":", 1)
                key = key.lower()
                if key in headers or key not in {b"content-length", b"content-type", b"cache-control", b"x-content-type-options", b"connection", b"date"}:
                    raise ValueError
                headers[key] = value.strip()
            length = headers.get(b"content-length", b"")
            if (headers.get(b"content-type") != b"application/json" or headers.get(b"cache-control") != b"no-store, private"
                    or not re.fullmatch(rb"[1-9][0-9]{0,3}", length) or int(length) > MAX_BODY):
                raise ValueError
            raw = await reader.readexactly(int(length))
            if await reader.read(1) != b"":
                raise ValueError
            elapsed = (time.monotonic() - start) * 1000
            return decode(raw, station, int(elapsed) + 1)
    finally:
        if writer is not None:
            writer.close()
