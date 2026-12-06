"""Loopback aiohttp with real sockets, HA middleware and registry substituted."""

import importlib
from pathlib import Path
import ssl
import subprocess
import sys
from tempfile import TemporaryDirectory
import types
import unittest

from aiohttp import TCPConnector, web
from aiohttp.test_utils import TestClient, TestServer
from yarl import URL

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "custom_components"))
S = types.SimpleNamespace
LOADED = object()
for name, attrs in {
    "homeassistant": {}, "homeassistant.components": {}, "homeassistant.components.http": {},
    "homeassistant.components.http.const": {"KEY_HASS_USER": "user", "KEY_HASS_REFRESH_TOKEN_ID": "refresh"},
    "homeassistant.config_entries": {"ConfigEntryState": S(LOADED=LOADED)},
    "homeassistant.helpers": {},
    "homeassistant.helpers.http": {"HomeAssistantView": object, "KEY_AUTHENTICATED": "authenticated"},
}.items():
    sys.modules[name] = m = types.ModuleType(name)
    vars(m).update(attrs)

demo = importlib.import_module("fregat_dialogue_demo")
AUTH = {"Authorization": "Bearer normal"}


def config():
    return {"lan_peer": "192.168.88.200/32", "stations": {
        i: {"entry_id": "owner", "subentry_id": f"s{i}"} for i in demo.STATIONS
    }}


def registry():
    return S(entry_id="owner", state=LOADED, subentries={
        f"s{i}": S(subentry_type="station", data={"station_id": i, "device": row[0]})
        for i, row in demo.STATIONS.items()
    })


@web.middleware
async def fake_ha(req, handler):
    kind = req.headers.get("Authorization", "").removeprefix("Bearer ")
    if kind in {"normal", "ordinary", "inactive", "system", "no_refresh"}:
        req["authenticated"] = True
        req["refresh"] = "mock" if kind != "no_refresh" else ""
        req["user"] = S(is_active=kind != "inactive", is_admin=kind != "ordinary", system_generated=kind == "system")
    return await handler(req.clone(remote="127.0.0.1"))  # deliberately fake remote; irrelevant to the guard


class Contract(unittest.IsolatedAsyncioTestCase):
    def test_strict_yaml(self):
        self.assertEqual(demo.load_config(config())[0], "192.168.88.200")
        self.assertIs(demo.CONFIG_SCHEMA(whole := {demo.DOMAIN: config(), "other": {}}), whole)
        for change in ({"lan_peer": "192.168.88.0/24"}, {"lan_peer": "192.168.88.255/32"},
                       {"lan_peer": "127.0.0.1/32"}, {"lan_peer": "::ffff:192.168.88.200/128"},
                       {"stations": {str(i): x for i, x in config()["stations"].items()}},
                       {"stations": dict.fromkeys((1, 2, 10), {"entry_id": "x", "subentry_id": "y"})},
                       {"mode": "live"}, {"url": "https://example.invalid"}):
            with self.subTest(change=change), self.assertRaises(demo.vol.Invalid):
                demo.CONFIG_SCHEMA({demo.DOMAIN: config() | change})

    async def test_registration_and_acl(self):
        entry = registry()
        entries = [entry]
        views = []

        async def executor(fn):
            return fn()

        hass = S(config_entries=S(async_entries=lambda domain: entries if domain == "station_llm" else []),
                 is_stopping=False, http=S(register_view=views.append), async_add_executor_job=executor)
        self.assertTrue(await demo.async_setup(hass, {demo.DOMAIN: config()}))
        self.assertEqual([v.name for v in views], ["api:fregat_dialogue_demo:read", "api:fregat_dialogue_demo:script"])
        app = web.Application(middlewares=[fake_ha])
        for view in views:
            view.peer = "127.0.0.1"  # injectable only in tests; the YAML contract rejects this address

            async def get(req, view=view):
                return await view.get(req, **req.match_info)

            app.router.add_get(view.url, get, allow_head=False)

        with TemporaryDirectory() as tmp:
            private = Path(tmp) / "test.pem"
            public = Path(tmp) / "cert.pem"
            subprocess.run(["openssl", "req", "-x509", "-newkey", "ed25519", "-nodes", "-days", "1",
                            "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
                            "-keyout", private, "-out", public], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            server_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            server_ctx.load_cert_chain(public, private)
            verify = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            verify.load_verify_locations(cafile=public)
            server = TestServer(app)
            await server.start_server(ssl=server_ctx)
            async with TestClient(server, connector=TCPConnector(ssl=verify)) as client:
                path = demo.PATH + "/owner/s1/1"

                async def refused(uri=path, expected=403, headers=AUTH):
                    async with client.get(uri, headers=headers) as response:
                        self.assertEqual(response.status, expected)
                        self.assertEqual(response.headers["Cache-Control"], "no-store, private")
                        self.assertEqual(await response.read(), b"")

                messages = set()
                for i in demo.STATIONS:
                    async with client.get(f"{demo.PATH}/owner/s{i}/{i}", headers=AUTH) as response:
                        self.assertEqual(response.status, 200)
                        self.assertEqual(response.headers["Cache-Control"], "no-store, private")
                        body = await response.json()
                        self.assertEqual(set(body), {"demo", "station_id", "heard", "speech"})
                        self.assertIs(body["demo"], True)
                        self.assertEqual(body["station_id"], i)
                        for k in ("heard", "speech"):
                            self.assertTrue(body[k].startswith("ДЕМО: "))
                            messages.add(body[k])
                self.assertEqual(len(messages), 6)
                for kind in ("ordinary", "inactive", "system", "no_refresh", "wrong"):
                    await refused(headers={"Authorization": f"Bearer {kind}"})
                await refused(headers={})
                for header in ("Forwarded", "X-Forwarded-For", "X-Forwarded-Proto", "X-Real-IP"):
                    await refused(headers=AUTH | {header: "127.0.0.1"})
                await refused(path + "?mode=live", 400)
                await refused(path[:-1] + "3", 400)
                await refused(URL(path[:-1] + "%31", encoded=True), 400)
                await refused(path.replace("s1", "s2"))
                await refused(path.replace("owner", "other"))
                async with client.post(path, headers=AUTH) as response:
                    self.assertEqual(response.status, 405)
                async with client.get(demo.SCRIPT) as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.headers["Cache-Control"], "no-store, private")
                    self.assertNotIn(demo.STATIONS[1][1], await response.text())
                for view in views:
                    view.peer = "192.168.88.200"
                await refused()
                await refused(demo.SCRIPT, headers={})
                views[0].peer = "127.0.0.1"
                entry.state = object()
                await refused()
                entry.state = LOADED
                entry.subentries["s1"].data["device"] = demo.STATIONS[2][0]
                await refused()
                entry.subentries["s1"].data["device"] = demo.STATIONS[1][0]
                entries.append(S(entry_id="other", state=LOADED, subentries={"bad": S(subentry_type="station", data={"station_id": "1"})}))
                await refused()
                entries.pop()

        async with TestClient(TestServer(app)) as client:
            async with client.get(demo.PATH + "/owner/s1/1", headers=AUTH) as response:
                self.assertEqual(response.status, 403)
