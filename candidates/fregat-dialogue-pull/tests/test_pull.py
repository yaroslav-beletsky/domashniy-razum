import asyncio
import importlib
import ipaddress
import io
import json
import ssl
import sys
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import ModuleType, SimpleNamespace as NS

import pytest
from aiohttp import web
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization as serial
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.x509.oid import NameOID

HERE = Path(__file__).resolve().parent
pkg = ModuleType("station_llm")
pkg.__path__ = [str(HERE.parent / "ha"), str(HERE.parent.parent / "fregat-dialogue/baseline/ha")]
sys.modules["station_llm"] = pkg
p = importlib.import_module("station_llm.dialogue_pull")


def ca():
    k = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "fixture CA")])
    return k, cert(k, name, name).add_extension(x509.BasicConstraints(ca=True, path_length=0), True).sign(k, hashes.SHA256())


def cert(key, name, issuer):
    now = datetime.now(timezone.utc)
    return (x509.CertificateBuilder().subject_name(name).issuer_name(issuer).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=5))
            .not_valid_after(now + timedelta(minutes=5)))


def material(tmp_path, *, san=x509.IPAddress(ipaddress.ip_address("127.0.0.1"))):
    cakey, cacert = ca()
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
    leaf = cert(key, name, cacert.subject)
    if san is not None:
        leaf = leaf.add_extension(x509.SubjectAlternativeName([san]), False)
    pem = leaf.sign(cakey, hashes.SHA256()).public_bytes(serial.Encoding.PEM)
    leaf_path, key_path = tmp_path / "leaf.pem", tmp_path / "tls-key.pem"
    leaf_path.write_bytes(pem)
    key_path.touch(mode=0o600)
    key_path.write_bytes(key.private_bytes(serial.Encoding.PEM, serial.PrivateFormat.PKCS8, serial.NoEncryption()))
    return cacert.public_bytes(serial.Encoding.PEM), leaf_path, key_path


def fixture(station, **overrides):
    now = p.wall_ms()
    return {"station_id": station, "device": p.STATIONS[station], "captured_ms": now,
            "heard": [{"ts_ms": now - 20, "text": "синтетика"}], "speech": [], **overrides}


@pytest.mark.parametrize("mode", ["good", "wrong ip", "dns only", "cn only", "wrong ca"])
async def test_probe_is_only_tls_and_exact_ip_san(tmp_path, mode):
    names = {"wrong ip": x509.IPAddress(ipaddress.ip_address("127.0.0.2")),
             "dns only": x509.DNSName("127.0.0.1"), "cn only": None}
    pem, leaf, key = material(tmp_path, **({"san": names[mode]} if mode in names else {}))
    server_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_tls.load_cert_chain(leaf, key)
    events = asyncio.Queue()

    async def connected(reader, writer):
        try:
            try:
                events.put_nowait(await asyncio.wait_for(reader.read(4096), 1))
            except ConnectionResetError:
                events.put_nowait(b"")
        finally:
            writer.close()

    trust = p.projection_tls(ca()[1].public_bytes(serial.Encoding.PEM) if mode == "wrong ca" else pem)
    async with await asyncio.start_server(connected, "127.0.0.1", 0, ssl=server_tls) as server:
        port = server.sockets[0].getsockname()[1]
        result = await p.tls_probe(trust, host="127.0.0.1", port=port)
        if mode == "good":
            assert result.startswith(f"verified peer=127.0.0.1:{port} protocol=TLSv1.")
            assert await asyncio.wait_for(events.get(), 1) == b""
        else:
            assert result == "certificate refused"
            async with p.projection_session(trust) as session:
                assert await p.fetch_snapshot(session, Ed25519PrivateKey.generate(), 1, origin=f"https://127.0.0.1:{port}") is None
            assert events.empty()


async def test_same_unsigned_response_signed_request_handler(tmp_path, monkeypatch):
    pem, leaf, key = material(tmp_path)
    signer = Ed25519PrivateKey.generate()
    pub = tmp_path / "signer.pub"
    pub.write_bytes(signer.public_key().public_bytes(serial.Encoding.PEM, serial.PublicFormat.SubjectPublicKeyInfo))
    proc = await asyncio.create_subprocess_exec("node", str(HERE / "projection-fixture.mjs"), leaf, key, pub,
                                                stdout=asyncio.subprocess.PIPE)
    try:
        port = int(await asyncio.wait_for(proc.stdout.readline(), 3))
        origin = f"https://127.0.0.1:{port}"
        monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
        monkeypatch.setenv("NO_PROXY", "")
        async with p.projection_session(p.projection_tls(pem)) as session:
            for station in p.STATIONS:
                doc = await p.fetch_snapshot(session, signer, station, origin=origin)
                assert doc["heard"][0]["text"] == f"voice.asr {station}"
                assert doc["speech"][0]["text"] == f"voice.final {station}"
            stranger = Ed25519PrivateKey.generate()
            assert await p.fetch_snapshot(session, stranger, 1, origin=origin) is None
    finally:
        if proc.returncode is None:
            proc.terminate()
        await proc.wait()


async def test_no_redirect_framing_body_size_and_timeout(tmp_path, monkeypatch, caplog):
    pem, leaf, key = material(tmp_path)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(leaf, key)
    result, calls = ["redirect"], []

    async def handler(request):
        calls.append(request.path)
        assert await request.read() == b""
        if result[0] == "redirect":
            return web.Response(status=307, headers={"Location": "/trap"})
        if result[0] == "timeout":
            body = web.StreamResponse(headers={"Content-Type": "application/json", "Content-Length": "10"})
            await body.prepare(request)
            await asyncio.sleep(.2)
            return body
        if result[0] == "chunked":
            body = web.StreamResponse(headers={"Content-Type": "application/json"})
            body.enable_chunked_encoding()
            await body.prepare(request)
            return body
        if result[0] == "oversize":
            return web.Response(body=b"a" * 32_001, content_type="application/json")
        if result[0] == "gzip":
            return web.Response(body=b"not gzip", content_type="application/json", headers={"Content-Encoding": "gzip"})
        return web.json_response(fixture(1) | {"hidden": "fixture secret"})

    app = web.Application()
    app.router.add_post(p.PROJECTION_PATH, handler)
    app.router.add_post("/trap", handler)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    try:
        await web.TCPSite(runner, "127.0.0.1", 0, ssl_context=tls).start()
        origin = f"https://127.0.0.1:{runner.addresses[0][1]}"
        monkeypatch.setattr(p, "TIMEOUT_S", .1)
        async with p.projection_session(p.projection_tls(pem)) as session:
            signer = Ed25519PrivateKey.generate()
            for result[0] in ("redirect", "chunked", "oversize", "gzip", "json", "timeout"):
                assert await p.fetch_snapshot(session, signer, 1, origin=origin) is None
        assert calls == [p.PROJECTION_PATH] * 6
        assert "fixture secret" not in caplog.text
    finally:
        await runner.cleanup()


def test_strict_payload():
    now = p.wall_ms()
    good = fixture(1)
    for bad in (dict(station_id=True), dict(device=p.STATIONS[2]), dict(captured_ms=now-3000), dict(extra=1),
                dict(speech=[{"ts_ms": now, "text": "invisible\u202e"}]), dict(heard=good["heard"]*6)):
        with pytest.raises(ValueError):
            p.parse_snapshot(json.dumps(good | bad).encode(), 1, now, now+1_000)
    with pytest.raises(ValueError):
        p.parse_snapshot(b'{"station_id":1,' + json.dumps(good).encode()[1:], 1, now, now+1_000)
    assert set(p.parse_snapshot(json.dumps(good).encode(), 1, now, now+1_000)) == {"heard", "speech"}


def test_fail_closed_key_and_probe_does_not_open_it(tmp_path, monkeypatch):
    config, run = tmp_path / "config", tmp_path / "run"
    config.mkdir(mode=0o700)
    (config / "adapter-ca.pem").write_bytes(ca()[1].public_bytes(serial.Encoding.PEM))
    (config / "mode").write_text("tls-only\n")
    monkeypatch.setattr(p, "RUNTIME_DIR", run)
    assert p.load_settings(config)[::2] == ("tls-only", None)
    (config / "mode").write_text("pull\n")
    with pytest.raises(FileNotFoundError):
        p.load_settings(config)
    run.mkdir(mode=0o700)
    private = run / "projection-key.pem"
    private.write_bytes(Ed25519PrivateKey.generate().private_bytes(serial.Encoding.PEM, serial.PrivateFormat.PKCS8,
                                                                serial.NoEncryption()))
    private.chmod(0o400)
    with pytest.raises((ValueError, OSError)):  # A normal directory is not a read-only tmpfs mount.
        p.load_settings(config)
    monkeypatch.setattr(p, "_private_mount", lambda _: True)
    assert p.load_settings(config)[0] == "pull"
    private.chmod(0o440)
    with pytest.raises(ValueError):
        p.load_settings(config)
    dest = run / "private.pem"
    private.rename(dest)
    private.symlink_to(dest)
    with pytest.raises(OSError):
        p.load_settings(config)


def test_mount_requires_exact_same_id_readonly_tmpfs(monkeypatch):
    def fake_open(path, **_):
        assert path == "/proc/self/mountinfo"
        return io.StringIO(mount[0])

    def fake_fdinfo(path, **_):
        assert str(path) == "/proc/self/fdinfo/89"
        return "pos:\t0\nmnt_id:\t42\nino:\t270\n"

    good = f"42 11 0:80 / {p.RUNTIME_DIR} ro,nosuid,nodev - tmpfs tmpfs rw,size=1024k\n"
    mount = [good]
    monkeypatch.setattr(p, "open", fake_open, raising=False)
    monkeypatch.setattr(Path, "read_text", fake_fdinfo)
    assert p._private_mount(89)
    for bad in (good.replace("42 11", "44 11"), good.replace(" ro,", " rw,"),
                good.replace("- tmpfs ", "- overlay "), good.replace(str(p.RUNTIME_DIR), "/ssl")):
        mount[0] = bad
        assert not p._private_mount(89)


@pytest.fixture
def ha_modules(monkeypatch):
    loaded = object()

    def require_admin(method):
        async def checked(self, request, *args):
            if not request.admin:
                raise web.HTTPUnauthorized
            return await method(self, request, *args)
        return checked

    for name, namespace in {"homeassistant": {}, "homeassistant.components": {},
        "homeassistant.components.http": {"require_admin": require_admin},
        "homeassistant.core": {"HomeAssistant": object, "HassJob": lambda f: f},
        "homeassistant.config_entries": {"ConfigEntryState": NS(LOADED=loaded), "ConfigEntry": list},
        "homeassistant.exceptions": {"ConfigEntryAuthFailed": Exception, "ConfigEntryNotReady": Exception},
        "homeassistant.helpers": {}, "homeassistant.helpers.http": {"HomeAssistantView": object},
        "homeassistant.helpers.aiohttp_client": {"async_get_clientsession": None},
        "station_llm.bridge": dict.fromkeys(("BridgeAuthError", "BridgeClient", "BridgeError")),
        "station_llm.coordinator": {"StationLlmCoordinator": object},
        "station_llm.model": {"display_name": None}}.items():
        m = ModuleType(name); m.__dict__.update(namespace); monkeypatch.setitem(sys.modules, name, m)
    monkeypatch.delitem(sys.modules, "station_llm.dialogue_http", raising=False)
    return importlib.import_module("station_llm.dialogue_http"), loaded


def stub(loaded):
    entries = [NS(entry_id=f"fixture{station}", state=loaded, data={"host": p.HOST}, subentries={f"s{station}":
        NS(subentry_type="station", data={"station_id": station, "device": device})}) for station, device in p.STATIONS.items()]
    hass = NS(config_entries=NS(async_entries=lambda _: entries),
              async_create_background_task=lambda co, name, eager_start: asyncio.create_task(co, name=name))
    return hass, entries


async def test_core_one_loop_owner_race_and_shutdown(ha_modules, monkeypatch):
    http, loaded = ha_modules
    hass, entries = stub(loaded)
    core = http.CoreDialogue(hass, "TLS", "key")
    running, polls, closed = 0, asyncio.Queue(), asyncio.Queue()
    gates = {station: asyncio.Event() for station in p.STATIONS}

    @asynccontextmanager
    async def session(_):
        nonlocal running
        running += 1
        try:
            assert running == 1
            yield None
        finally:
            running -= 1
            closed.put_nowait(True)

    async def fetch(_session, _key, station):
        polls.put_nowait(station)
        await gates[station].wait()
        return {"heard": fixture(station)["heard"], "speech": []}

    monkeypatch.setattr(http, "projection_session", session)
    monkeypatch.setattr(http, "fetch_snapshot", fetch)
    for entry in entries:
        core.attach(entry.entry_id)
    assert await asyncio.wait_for(polls.get(), .5) == 1
    await core.detach("fixture1")  # Invalidates an in-flight response even after attaching the same id again.
    core.attach("fixture1")
    gates[1].set()
    assert await asyncio.wait_for(polls.get(), .5) == 2
    assert 1 not in core.snapshots
    gates[2].set()
    assert await asyncio.wait_for(polls.get(), .5) == 10
    assert 2 in core.snapshots
    await core.detach("fixture1")
    await core.detach("fixture2")
    assert not core.snapshots
    await core.detach("fixture10")
    assert running == 0 and core.expiry is None and not closed.empty()
    core.attach("fixture10")
    assert await asyncio.wait_for(polls.get(), .5) == 10
    await core.shutdown()
    assert core.key is None and running == 0 and core.task is None
    assert core.expiry is None and not core.snapshots and polls.empty()


async def test_views_native_tls_admin_pairs_collisions_and_independent_expiry(ha_modules, monkeypatch):
    http, loaded = ha_modules
    hass, entries = stub(loaded)
    core = http.CoreDialogue(hass, "TLS", "key")
    core.entries = {e.entry_id: object() for e in entries}  # Prevent any network activity.
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT).wrap_bio(ssl.MemoryBIO(), ssl.MemoryBIO(), server_hostname="fixture")
    monkeypatch.setattr(ssl.SSLObject, "version", lambda _: "TLSv1.3")
    read, script = http.DialogueReadView(core), http.DialogueScriptView(core)
    req = NS(admin=True, query_string="", transport=NS(get_extra_info=lambda _: tls))
    assert (await script.get(req)).status == 200 and not hasattr(script, "post") and not hasattr(read, "post")
    assert read.requires_auth and not read.cors_allowed
    assert (await read.get(NS(admin=True, transport=None, secure=True), "fixture1", "1")).status == 403
    with pytest.raises(web.HTTPUnauthorized):
        await read.get(NS(admin=False, transport=req.transport), "fixture1", "1")
    for station in p.STATIONS:
        core._publish(station, core.owner(station), {"heard": fixture(station)["heard"], "speech": []})
    for station in p.STATIONS:
        assert (await read.get(req, "unknown", str(station))).status == 403
        doc = await read.get(req, f"fixture{station}", str(station))
        assert doc.headers["Cache-Control"] == "no-store, private"
        assert json.loads(doc.body)["snapshot"]["station_id"] == station
        assert json.loads(doc.body)["snapshot"]["ttl_ms"] <= 25_000
    # Let the real event-loop timer remove one short lease even without a read.
    owner, _, snap = core.snapshots[1]
    deadline2 = core.snapshots[2][1]
    core.snapshots[1] = owner, core.loop.time() + .01, snap
    core._expire()
    await asyncio.sleep(.03)
    assert 1 not in core.snapshots and core.snapshots[2][1] == deadline2 and 10 in core.snapshots
    entries[1].subentries["duplicate"] = NS(subentry_type="station", data={"station_id": "2", "device": "wrong"})
    assert (await read.get(req, "fixture2", "2")).status == 403
    await core.shutdown()


async def test_mode_registers_only_two_gets_and_probe_has_no_routes(ha_modules, monkeypatch):
    http, _ = ha_modules
    spec = importlib.util.spec_from_file_location("station_llm", HERE.parent / "ha/__init__.py",
                                                 submodule_search_locations=pkg.__path__)
    component = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(component)
    calls = []

    async def executor(_loader, _path):
        return settings[0]

    async def probe(context):
        assert context == "context"
        calls.append("probe")
        return "transport unavailable"

    monkeypatch.setattr(component, "tls_probe", probe)
    settings = [None]
    hass = NS(data={}, config=NS(path=lambda s: s), http=NS(register_view=calls.append),
              async_add_executor_job=executor, async_add_shutdown_job=calls.append)
    assert await component.async_setup(hass, {}) and calls == []
    settings[0] = "tls-only", "context", None
    assert await component.async_setup(hass, {}) and calls == ["probe"]
    settings[0] = "pull", "context", "key"
    assert await component.async_setup(hass, {})
    assert [type(x) for x in calls[2:]] == [http.DialogueReadView, http.DialogueScriptView]
    assert all(not hasattr(x, "post") for x in calls[2:])
    await calls[1]()
