"""Direct Core → adapter projection. No HA state or persistence here."""

import asyncio
import json
import os
import re
import secrets
import socket
import ssl
import stat
import time
import unicodedata
from contextlib import contextmanager, suppress
from pathlib import Path

from aiohttp import ClientError, ClientSession, ClientTimeout, DummyCookieJar, TCPConnector
from cryptography import x509
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, load_pem_private_key

HOST = "192.168.88.207"
PORT = 4120
ORIGIN = f"https://{HOST}:{PORT}"
PROJECTION_PATH = "/v1/dialogue-projection"
STATIONS = {1: "192.168.88.48-5555", 2: "192.168.88.79-5555", 10: "192.168.88.27-5555"}
RUNTIME_DIR = Path("/run/station-llm-dialogue")
MAX_BODY = 32_000
MAX_AGE_MS = 900_000
PERIOD_S = 12.0
TIMEOUT_S = 3.0
LEASE_S = 25.0


def wall_ms():
    return time.time_ns() // 1_000_000


@contextmanager
def _directory(path, *, private=False):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        if st.st_uid not in (0, os.geteuid()) or st.st_mode & 0o022:
            raise ValueError
        if private and (st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o700):
            raise ValueError
        yield fd
    finally:
        os.close(fd)


def _file(directory, name, limit, *, private=False):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as file:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid not in (0, os.geteuid()) or st.st_mode & 0o022:
            raise ValueError
        if private and (st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o400 or st.st_nlink != 1):
            raise ValueError
        data = file.read(limit + 1)
        if not 0 < len(data) <= limit:
            raise ValueError
        return data


def _private_mount(directory):
    # Defense in depth: not a proof of namespace isolation or backup exclusion.
    # Linux Core must see a dedicated read-only tmpfs mount at the exact opened path.
    fdinfo = Path(f"/proc/self/fdinfo/{directory}").read_text(encoding="ascii")
    match = re.search(r"^mnt_id:\s+(\d+)$", fdinfo, re.M)
    if match is None:
        return False
    with open("/proc/self/mountinfo", encoding="ascii") as mounts:
        for line in mounts:
            fields = line.split()
            if fields and fields[0] == match[1]:
                separator = fields.index("-")
                return (fields[4] == str(RUNTIME_DIR) and "ro" in fields[5].split(",")
                        and fields[separator + 1] == "tmpfs")
    return False


def projection_tls(pem):
    certs = x509.load_pem_x509_certificates(pem)
    if len(certs) != 1:
        raise ValueError
    try:
        if not certs[0].extensions.get_extension_for_class(x509.BasicConstraints).value.ca:
            raise ValueError
    except (x509.ExtensionNotFound, x509.DuplicateExtension):
        raise ValueError from None
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)  # No OS trust, SSL_CERT_FILE or keylog.
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.hostname_checks_common_name = False
    context.load_verify_locations(cadata=certs[0].public_bytes(Encoding.PEM).decode("ascii"))
    return context


def load_settings(config_dir):
    if not os.path.lexists(config_dir):
        return None
    with _directory(config_dir) as directory:
        mode = _file(directory, "mode", 32)
        if mode in (b"off", b"off\n"):
            return None
        if mode not in (b"tls-only", b"tls-only\n", b"pull", b"pull\n"):
            raise ValueError
        tls = projection_tls(_file(directory, "adapter-ca.pem", 16_384))
    if mode.rstrip(b"\n") == b"tls-only":
        return "tls-only", tls, None
    with _directory(RUNTIME_DIR, private=True) as directory:
        if not _private_mount(directory):
            raise ValueError
        try:
            key = load_pem_private_key(_file(directory, "projection-key.pem", 1024, private=True), None)
        except (TypeError, UnsupportedAlgorithm):
            raise ValueError from None
        if not isinstance(key, Ed25519PrivateKey):
            raise ValueError
    return "pull", tls, key


async def tls_probe(context, *, host=HOST, port=PORT):
    # With a numeric IP, OpenSSL verifies the iPAddress SAN (never a DNS SAN or CN).
    # Do not create an HTTP session, call writer.write(), or query the adapter handler.
    writer = None
    try:
        async with asyncio.timeout(TIMEOUT_S):
            _, writer = await asyncio.open_connection(host, port, ssl=context,
                server_hostname=host, family=socket.AF_INET, flags=socket.AI_NUMERICHOST)
            peer = writer.get_extra_info("peername")
            version = writer.get_extra_info("ssl_object").version()
            if not peer or peer[:2] != (host, port) or version not in {"TLSv1.2", "TLSv1.3"}:
                return "peer refused"
            writer.close()  # TLS close_notify, not application data.
            with suppress(TimeoutError, OSError):
                await asyncio.wait_for(writer.wait_closed(), .2)
            return f"verified peer={host}:{port} protocol={version}"
    except ssl.SSLCertVerificationError:
        return "certificate refused"
    except (TimeoutError, OSError):
        return "transport unavailable"
    finally:
        if writer is not None:
            # No potentially unbounded TLS close_notify round-trip.
            writer.transport.abort()


def _unique(items):
    result = {}
    for k, v in items:
        if k in result:
            raise ValueError
        result[k] = v
    return result


def parse_snapshot(raw, station, sent, now):
    data = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
    if not isinstance(data, dict) or set(data) != {"station_id", "device", "captured_ms", "heard", "speech"}:
        raise ValueError
    captured = data["captured_ms"]
    if (type(data["station_id"]) is not int or data["station_id"] != station or data["device"] != STATIONS[station]
        or type(captured) is not int or not max(sent - 2_000, now - 5_000) <= captured <= now + 2_000):
        raise ValueError
    snapshot = {}
    for field, cap in (("heard", 300), ("speech", 1000)):
        rows = data[field]
        if not isinstance(rows, list) or len(rows) > 5:
            raise ValueError
        for row in rows:
            if not isinstance(row, dict) or set(row) != {"ts_ms", "text"}:
                raise ValueError
            stamp, text = row["ts_ms"], row["text"]
            if (type(stamp) is not int or not 1 <= stamp <= captured or stamp < captured - MAX_AGE_MS
                or not isinstance(text, str) or not text.strip() or len(text) > cap
                or any(unicodedata.category(c) in {"Cc", "Cf", "Cs"} for c in text)):
                raise ValueError
        snapshot[field] = [row for row in rows if row["ts_ms"] > now - MAX_AGE_MS]
    return snapshot


def projection_session(context):
    # Dedicated client: no HA shared cookies, auth, proxy, redirects, DNS, HTTP or IPv6 fallback.
    connector = TCPConnector(ssl=context, family=socket.AF_INET, force_close=True, limit=1, use_dns_cache=False)
    return ClientSession(connector=connector, timeout=ClientTimeout(total=TIMEOUT_S), trust_env=False,
                         cookie_jar=DummyCookieJar(), auto_decompress=False, max_line_size=4096, max_field_size=4096)


async def fetch_snapshot(session, key, station, *, origin=ORIGIN, clock=wall_ms):
    if type(station) is not int or station not in STATIONS:
        return None
    sent = clock()
    nonce = secrets.token_hex(32)
    message = (f"station-llm-projection-v2\n{ORIGIN}\nPOST\n{PROJECTION_PATH}\n"
               f"{sent}\n{nonce}\n{station}\n{STATIONS[station]}\n").encode("utf-8")
    headers = {"Content-Length": "0", "X-Dialogue-Station": str(station), "X-Projection-Time": str(sent),
               "X-Projection-Nonce": nonce, "X-Projection-Signature": key.sign(message).hex()}
    try:
        async with session.post(origin + PROJECTION_PATH, data=b"", headers=headers, allow_redirects=False,
                                skip_auto_headers={"Accept-Encoding", "Content-Type"}) as reply:
            length = reply.content_length
            if (reply.status != 200 or reply.headers.getall("Content-Type", []) != ["application/json"]
                or length is None or not 1 <= length <= MAX_BODY
                or reply.headers.getall("Content-Length", []) != [str(length)]
                or "Content-Encoding" in reply.headers or "Transfer-Encoding" in reply.headers):
                return None
            raw = await reply.content.readexactly(length)
            return parse_snapshot(raw, station, sent, clock())
    except (ClientError, TimeoutError, OSError, asyncio.IncompleteReadError, ValueError, RecursionError):
        return None  # Never log headers, bodies, or upstream exceptions.
