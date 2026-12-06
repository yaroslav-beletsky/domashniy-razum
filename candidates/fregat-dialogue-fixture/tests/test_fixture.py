import asyncio
import hashlib
import importlib
import json
import os
from pathlib import Path
import select
import ssl
import subprocess
import sys
import types
import unittest
from unittest.mock import patch

from aiohttp import TCPConnector, web
from aiohttp.test_utils import TestClient, TestServer
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
from datetime import datetime, timedelta, timezone
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "core" / "custom_components"))
S = types.SimpleNamespace
LOADED = object()

# Only the HA interfaces used by the companion are stubbed; aiohttp, SSL and the
# Go server are real. No HA or Supervisor process is launched.
for name, attrs in {
    "homeassistant": {}, "homeassistant.components": {}, "homeassistant.components.http": {},
    "homeassistant.components.http.const": {"KEY_HASS_USER": "user", "KEY_HASS_REFRESH_TOKEN_ID": "refresh"},
    "homeassistant.config_entries": {"ConfigEntryState": S(LOADED=LOADED)},
    "homeassistant.helpers": {},
    "homeassistant.helpers.http": {"HomeAssistantView": object, "KEY_AUTHENTICATED": "authenticated"},
}.items():
    sys.modules[name] = m = types.ModuleType(name)
    vars(m).update(attrs)

core = importlib.import_module("fregat_dialogue_fixture")
transport = importlib.import_module("fregat_dialogue_fixture.transport")


def cert(usage, dns=None):
    now = datetime.now(timezone.utc)
    key = ed25519.Ed25519PrivateKey.generate()
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "fixture-test-only")])
    builder = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
        .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(minutes=10)).add_extension(x509.ExtendedKeyUsage([usage]), False)
        .add_extension(x509.BasicConstraints(False, None), True)
        .add_extension(x509.KeyUsage(True, False, False, False, False, False, False, False, False), True))
    if dns:
        builder = builder.add_extension(x509.SubjectAlternativeName([x509.DNSName(dns)]), False)
    return (builder.sign(key, None).public_bytes(serialization.Encoding.PEM),
        key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))


class TLS(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        temp = TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        server, key = cert(ExtendedKeyUsageOID.SERVER_AUTH, transport.NAME)
        client, reader_key = cert(ExtendedKeyUsageOID.CLIENT_AUTH)
        wrong, wrong_key = cert(ExtendedKeyUsageOID.CLIENT_AUTH)
        cls.server = server
        cls.pin = hashlib.sha256(ssl.PEM_cert_to_DER_cert(server.decode())).hexdigest()
        cls.reader = Path(temp.name) / "reader.pem"
        cls.reader.write_bytes(client + reader_key)
        cls.wrong = Path(temp.name) / "wrong.pem"
        cls.wrong.write_bytes(wrong + wrong_key)
        binary = Path(temp.name) / "app-test"
        subprocess.run(["go", "test", "-c", "-o", binary, "main.go", "main_test.go"],
                       cwd=ROOT / "app/fregat_dialogue_fixture", check=True)
        child = subprocess.Popen([binary, "-test.run=^TestLoopbackHelper$"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 env={**os.environ, "FIXTURE_TEST_CHILD": "1"})
        def cleanup():
            child.stdin.close()
            child.wait(timeout=5)
            child.stdout.close()
        cls.addClassCleanup(cleanup)
        child.stdin.write(json.dumps({"server_cert": server.decode(), "server_key": key.decode(), "client_cert": client.decode()}).encode()+b"\n")
        child.stdin.flush()
        if not select.select([child.stdout], [], [], 5)[0]:
            raise RuntimeError("test App startup timed out")
        cls.port = int(child.stdout.readline())

    async def connect(self, context, pin, station=1):
        real = asyncio.open_connection
        async def route(ip, port, **kwargs):
            self.assertEqual((ip, port), ("172.30.33.149", 9443))
            return await real("127.0.0.1", self.port, **kwargs)
        with patch.object(transport.asyncio, "open_connection", route):
            return await transport.fetch("172.30.33.149", pin, context, station)

    async def test_real_mutual_tls_all_three(self):
        context = transport.context_for(self.server, self.reader, self.pin)
        for station, limit in {1: 15000, 2: 20000, 10: 25000}.items():
            x = await self.connect(context, self.pin, station)
            self.assertEqual(x["station_id"], station)
            self.assertTrue(0 < x["ttl_ms"] <= limit)
        again = await self.connect(context, self.pin)
        self.assertLess(again["ttl_ms"], 15000)

    async def test_wrong_client_and_pin_and_absent_credential(self):
        with self.assertRaises((ValueError, EOFError, OSError)):
            await self.connect(transport.context_for(self.server, self.wrong, self.pin), self.pin)
        with self.assertRaises(ValueError):
            await self.connect(transport.context_for(self.server, self.reader, self.pin), "0" * 64)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_verify_locations(cadata=self.server.decode())
        context.set_alpn_protocols(["http/1.1"])
        with self.assertRaises((EOFError, OSError)):
            await self.connect(context, self.pin)
        with self.assertRaises(ValueError):
            transport.context_for(self.server, self.reader, "0" * 64)


def settings():
    return {"app_ip": "172.30.33.149", "server_sha256": "a" * 64, "lan_peer": "192.168.88.200/32",
            "stations": {i: {"entry_id": "owner", "subentry_id": f"sub{i}"} for i in transport.STATIONS}}


class Guards(unittest.IsolatedAsyncioTestCase):
    def test_strict_settings(self):
        whole = {core.DOMAIN: settings(), "other": {}}
        self.assertIs(core.CONFIG_SCHEMA(whole), whole)
        with self.assertRaises(core.vol.Invalid):
            core.CONFIG_SCHEMA({core.DOMAIN: {**settings(), "lan_peer": "192.168.88.0/24"}})
        self.assertEqual(transport.load_config(settings())[2], "192.168.88.200")
        for key, value in [("lan_peer", "192.168.88.0/24"), ("lan_peer", "192.168.88.255/32"),
            ("lan_peer", "0.0.0.0/32"), ("app_ip", "172.30.32.1"), ("app_ip", "192.168.88.207"), ("app_ip", "localhost"),
            ("live", True), ("server_sha256", "a" * 63), ("stations", dict.fromkeys((True, 2, 10), {}))]:
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                transport.load_config({**settings(), key: value})
        with self.assertRaises((ValueError, OSError)):
            transport.load_context("a" * 64)  # fixed path is absent, no fallback

    def test_schema_and_ttl(self):
        self.assertIsNone(transport.decode(b"null", 1, 0))
        doc = {"station_id": 1, "ttl_ms": 4, "heard": "a", "speech": "b"}
        self.assertIsNone(transport.decode(json.dumps(doc), 1, 4))
        self.assertEqual(transport.decode(json.dumps(doc), 1, 2)["ttl_ms"], 2)
        for extra in [{"station_id": 2}, {"station_id": True}, {"ttl_ms": 25001}, {"heard": "\x00"}, {"unexpected": 1}]:
            with self.assertRaises(ValueError):
                transport.decode(json.dumps(doc | extra), 1, 0)
        with self.assertRaises(ValueError):
            transport.decode(b'{"ttl_ms":1,"ttl_ms":2}', 1, 0)

    async def test_view_real_aiohttp_tls_peer_and_auth(self):
        with TemporaryDirectory() as tmp:
            cert_pem, key = cert(ExtendedKeyUsageOID.SERVER_AUTH, "localhost")
            bundle = Path(tmp) / "tmp.pem"
            bundle.write_bytes(cert_pem + key)
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(bundle)
            verify = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            verify.check_hostname = False  # loopback user-view test trusts only this test cert
            verify.load_verify_locations(cadata=cert_pem.decode())
            sub = S(subentry_type="station", data={"station_id": 1, "device": transport.STATIONS[1]})
            entry = S(entry_id="owner", state=LOADED, subentries={"sub1": sub})
            entries = [entry]
            hass = S(config_entries=S(async_entries=lambda _: entries), is_stopping=False)
            view = core.ReadView(hass, None, transport.load_config(settings()))
            view.peer = "127.0.0.1"  # test-only injection; configuration rejects it
            @web.middleware
            async def ha_auth(req, handler):
                bearer = req.headers.get("Authorization")
                if bearer in {"Bearer admin", "Bearer ordinary"}:
                    req.update(authenticated=True, refresh="test", user=S(is_admin=bearer == "Bearer admin", is_active=True, system_generated=False))
                return await handler(req)
            app = web.Application(middlewares=[ha_auth])
            async def read(req):
                return await view.get(req, **req.match_info)
            app.router.add_get(view.url, read)
            path = core.PATH + "/owner/sub1/1"
            denied = ((path, {}, 403), (path, {"Authorization": "Bearer ordinary"}, 403),
                (path, {"Forwarded": "for=127.0.0.1"}, 403), (path, {"X-Forwarded-For": "127.0.0.1"}, 403),
                (path.replace("sub1", "sub2"), {}, 403), (path + "?raw=1", {}, 400), (path + "0", {}, 403))
            auth = {"Authorization": "Bearer admin"}
            server = TestServer(app)
            await server.start_server(ssl=context)
            async with TestClient(server, connector=TCPConnector(ssl=verify)) as client, asyncio.timeout(10):
                for index, (uri, hdr, status) in enumerate(denied):
                    with patch.object(core, "fetch", side_effect=AssertionError("unexpected upstream")):
                        async with client.get(uri, headers=(auth if index >= 2 else {}) | hdr) as resp:
                            self.assertEqual(resp.status, status)
                            self.assertEqual(resp.headers["Cache-Control"], "no-store, private")
                with patch.object(core, "fetch", return_value={"station_id": 1, "ttl_ms": 9000, "heard": "a", "speech": "b"}) as fetch:
                    async with client.get(path, headers=auth) as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertEqual((await resp.json())["snapshot"]["heard"], "a")
                    fetch.assert_awaited_once()
                view.peer = "192.168.88.200"
                async with client.get(path, headers=auth) as resp:
                    self.assertEqual(resp.status, 403)
                view.peer = "127.0.0.1"
                with patch.object(core, "fetch", side_effect=TimeoutError):
                    async with client.get(path, headers=auth) as resp:
                        self.assertEqual(resp.status, 503)
                        self.assertEqual(resp.headers["Cache-Control"], "no-store, private")
                async def unload_during_read(*args):
                    entry.state = object()
                    return {"station_id": 1, "ttl_ms": 9000, "heard": "a", "speech": "b"}
                with patch.object(core, "fetch", side_effect=unload_during_read):
                    async with client.get(path, headers=auth) as resp:
                        self.assertEqual(resp.status, 403)
                entry.state = LOADED
                entries.append(S(entry_id="wrong", state=LOADED, subentries={"bad": S(subentry_type="station", data={"station_id": "1"})}))
                async with client.get(path, headers=auth) as resp:
                    self.assertEqual(resp.status, 403)
            async with TestClient(TestServer(app)) as client:
                async with client.get(path, headers=auth) as resp:
                    self.assertEqual(resp.status, 403)
