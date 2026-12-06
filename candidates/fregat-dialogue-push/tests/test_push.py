import asyncio
import importlib
import json
import ssl
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import ModuleType, SimpleNamespace as NS

import pytest
from aiohttp import ClientSession, web
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from multidict import CIMultiDict

pkg = ModuleType("station_llm")
pkg.__path__ = [str(Path(__file__).resolve().parents[1] / "out/ha/station_llm")]
sys.modules["station_llm"] = pkg
p = importlib.import_module("station_llm.dialogue_push")


def body(wall, **changes):
    return json.dumps(dict(v=1, station_id=10, device=p.TARGET_DEVICE, source="voice_audit", captured_ms=wall,
        heard=[{"ts_ms": wall - 100, "text": "синтетика"}], speech=[], openclaw_final=None) | changes).encode()


def sign(key, nonce, raw):
    return key.sign(p.DOMAIN + nonce.encode() + b"\n" + raw).hex()


def test_signature_schema_replay_restart_and_ttl():
    key = Ed25519PrivateKey.generate()
    mono, wall = [1.0], 1_800_000_000_000
    fresh = lambda: p.PushStore(key.public_key(), lambda: mono[0], lambda: wall)
    store = fresh()
    nonce = store.challenge()
    raw = body(wall)
    sig = sign(key, nonce, raw)
    assert not store.ingest(nonce, sign(Ed25519PrivateKey.generate(), nonce, raw), raw)
    for bad in (body(wall, device="other"), body(wall, station_id=True), body(wall, extra="hidden"),
                body(wall - 20_001), b'{"v":1,' + raw[1:], body(wall, speech=[{"ts_ms": wall, "text": "a\x00"}]), b'a' * 32001):
        assert not store.ingest(nonce, sign(key, nonce, bad), bad)
    assert store.ingest(nonce, sig, raw)
    assert not store.ingest(nonce, sig, raw)
    restarted = fresh()
    assert restarted.challenge() != nonce
    assert not restarted.ingest(nonce, sig, raw)
    assert restarted.read() is None
    assert store.read()["heard"][0]["text"] == "синтетика"
    expired = store.challenge()
    mono[0] += 26
    assert store.read() is None and store.snapshot is None
    assert not store.ingest(expired, sign(key, expired, raw), raw)
    for _ in range(p.MAX_CHALLENGES):
        assert store.challenge()
    assert store.challenge() is None


def test_newer_acceptance_invalidates_older_and_window_caps_lease():
    key = Ed25519PrivateKey.generate()
    wall = 1_800_000_000_000
    t = [1.0]
    store = p.PushStore(key.public_key(), lambda: t[0], lambda: wall)
    older, newer = store.challenge(), store.challenge()
    raw = body(wall, heard=[{"ts_ms": wall - p.MAX_AGE + 500, "text": "fixture"}])
    assert store.ingest(newer, sign(key, newer, raw), raw)
    assert not store.ingest(older, sign(key, older, raw), raw)
    assert store.read()["ttl_ms"] == 500
    t[0] += .5
    assert store.read() is None


@pytest.mark.asyncio
async def test_http_concurrency_source_admin_and_station(monkeypatch, tmp_path):
    loaded = object()

    def require_admin(method):
        async def checked(self, request, *args):
            if not request.admin:
                raise web.HTTPUnauthorized
            return await method(self, request, *args)
        return checked

    for name, namespace in {"homeassistant": {}, "homeassistant.components": {}, "homeassistant.components.http": {"require_admin": require_admin},
                            "homeassistant.config_entries": {"ConfigEntryState": NS(LOADED=loaded)},
                            "homeassistant.helpers": {}, "homeassistant.helpers.http": {"HomeAssistantView": object}}.items():
        m = ModuleType(name); m.__dict__.update(namespace); monkeypatch.setitem(sys.modules, name, m)
    http = importlib.import_module("station_llm.dialogue_http")
    tls_key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "synthetic.invalid")])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(tls_key.public_key())
            .serial_number(1).not_valid_before(now - timedelta(minutes=1)).not_valid_after(now + timedelta(minutes=1))
            .sign(tls_key, hashes.SHA256()))
    cert_file, key_file = tmp_path / "fixture.crt", tmp_path / "fixture.key"
    cert_file.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_file.touch(mode=0o600)
    key_file.write_bytes(tls_key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    server_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_tls.load_cert_chain(cert_file, key_file)
    client_tls = ssl.create_default_context(cafile=str(cert_file))
    client_tls.check_hostname = False  # synthetic numeric loopback only
    seen = []

    async def probe(req):
        clone = req.clone(scheme="https", remote=http.MAC_IPV4)
        assert clone.secure and clone.remote == http.MAC_IPV4
        assert clone.transport.get_extra_info("peername")[0] == "127.0.0.1"
        seen.append(clone.transport.get_extra_info("ssl_object"))
        return web.Response(status=204 if http.native_tls(clone) else 403)

    app = web.Application()
    app.router.add_get("/", probe)
    runner = web.AppRunner(app)
    await runner.setup()
    try:
        for context, scheme, status in ((None, "http", 403), (server_tls, "https", 204)):
            site = web.TCPSite(runner, "127.0.0.1", 0, ssl_context=context)
            await site.start()
            port = runner.addresses[-1][1]
            async with ClientSession() as session, session.get(f"{scheme}://127.0.0.1:{port}/", ssl=client_tls) as res:
                assert res.status == status
    finally:
        await runner.cleanup()
    tls = seen[-1]
    key = Ed25519PrivateKey.generate()
    assert http.PUBLIC_FILE == Path(http.__file__).with_name("dialogue-ed25519.pub")
    pub = tmp_path / http.PUBLIC_FILE.name
    assert http.load_public_key(pub) is None
    for data in (b"", b"x" * 31, b"x" * 33, b"-----BEGIN PUBLIC KEY-----\n"):
        pub.write_bytes(data)
        assert http.load_public_key(pub) is None
    pub.write_bytes(key.public_key().public_bytes_raw())
    link = tmp_path / "link.pub"
    link.symlink_to(pub)
    assert http.load_public_key(link) is None
    pub.chmod(0o666)
    assert http.load_public_key(pub) is None
    pub.chmod(0o644)
    loaded_key = http.load_public_key(pub)
    assert loaded_key.public_bytes_raw() == key.public_key().public_bytes_raw()
    sub = NS(subentry_type="station", data={"station_id": 10, "device": p.TARGET_DEVICE})
    entry = NS(entry_id="fixture", state=loaded, subentries={"station": sub})
    core = http.CoreDialogue(NS(config_entries=NS(async_entries=lambda _: [entry])), loaded_key)
    c, s, r = http.ChallengeView(core), http.SnapshotView(core), http.DialogueReadView(core)
    script = http.DialogueScriptView(core)
    raw = body(core.stores[10].wall())
    gate = asyncio.Event()
    entered = asyncio.Queue()

    async def readexactly(size):
        assert size == len(raw)
        entered.put_nowait(1)
        await gate.wait()
        return raw

    def request(data=b"", peer=(http.MAC_IPV4, 12345), ssl_object=tls, **changes):
        req = NS(**(dict(secure=False, remote="192.0.2.1", query_string="", content_length=len(data), admin=True,
            content=NS(readexactly=readexactly),
            transport=NS(get_extra_info={"peername": peer, "ssl_object": ssl_object}.get),
            headers=CIMultiDict({"Content-Length": str(len(data)), "X-Dialogue-Station": "10"})) | changes))
        return req

    wrong_source = request(peer=("192.0.2.2", 12345), remote=http.MAC_IPV4)
    wrong_source.headers["X-Forwarded-For"] = http.MAC_IPV4
    wrong_source.headers["X-Station-Dialogue-Client"] = http.MAC_IPV4
    assert (await c.post(wrong_source)).status == 403
    sub.data["device"] = "wrong"
    assert (await c.post(request())).status == 403
    sub.data["device"] = p.TARGET_DEVICE
    nonce = json.loads((await c.post(request())).body)["challenge"]
    headers = CIMultiDict({"Content-Length": str(len(raw)), "Content-Type": "application/json",
                           "X-Dialogue-Station": "10", "X-Dialogue-Challenge": nonce, "X-Dialogue-Signature": sign(key, nonce, raw)})
    req = request(raw, headers=headers)
    forged = request(raw, peer=("127.0.0.1", 42123), headers=headers.copy(), ssl_object=None, remote=http.MAC_IPV4, secure=True)
    forged.headers.update({"Forwarded": "for=127.0.0.1;proto=https", "X-Forwarded-For": http.MAC_IPV4,
                           "X-Forwarded-Proto": "https", "X-Station-Dialogue-TLS": "1"})
    assert (await c.post(forged)).status == 403
    assert (await s.post(forged)).status == 403  # even with a valid signature; never consumes nonce
    assert (await r.get(forged, "fixture", "10")).status == 403
    forged.admin = False
    assert (await r.get(forged, "fixture", "10")).status == 403  # peer guard before handler's role check
    assert (await script.get(forged)).status == 403
    assert (await script.get(request())).status == 200
    assert nonce in core.stores[10].challenges and entered.empty()
    assert (await s.post(request(raw, headers=headers, peer=("192.0.2.99", 12345), remote=http.MAC_IPV4))).status == 403
    assert (await s.post(request(content_length=32001))).status == 413
    assert (await s.post(request(raw, headers=headers, transport=None))).status == 403
    tasks = [asyncio.create_task(s.post(req)) for _ in range(2)]
    for _ in tasks:
        await asyncio.wait_for(entered.get(), 1)
    assert (await s.post(req)).status == 429
    gate.set()
    assert sorted(x.status for x in await asyncio.gather(*tasks)) == [204, 403]
    assert (await s.post(req)).status == 403
    with pytest.raises(web.HTTPUnauthorized):
        await r.get(request(admin=False), "fixture", "10")
    assert (await r.get(request(), "fixture", "2")).status == 403
    assert (await r.get(request(), "wrong", "10")).status == 403
    out = await r.get(request(), "fixture", "10")
    assert out.headers["Cache-Control"] == "no-store, private" and json.loads(out.body)["snapshot"]["heard"]
    core.forget()
    assert json.loads((await r.get(request(), "fixture", "10")).body) == {"snapshot": None}

    # Each owner gets only its pair; challenges and expiration are independent.
    mono = [100.0]
    wall = 1_800_000_000_000
    entries = [entry]
    for sid in (1, 2):
        entries.append(NS(entry_id=f"fixture{sid}", state=loaded, subentries={str(sid):
            NS(subentry_type="station", data={"station_id": sid, "device": p.STATIONS[sid]})}))
    core.hass.config_entries.async_entries = lambda _: entries
    for store in core.stores.values():
        store.clock = lambda: mono[0]
        store.wall = lambda: wall
    for sid in (1, 2, 10):
        h = CIMultiDict({"Content-Length": "0", "X-Dialogue-Station": str(sid)})
        nonce = json.loads((await c.post(request(headers=h))).body)["challenge"]
        raw = body(wall, station_id=sid, device=p.STATIONS[sid], heard=[{"ts_ms": wall - 100, "text": f"fixture {sid}"}])
        h.update({"Content-Length": str(len(raw)), "Content-Type": "application/json",
                  "X-Dialogue-Challenge": nonce, "X-Dialogue-Signature": sign(key, nonce, raw)})
        other = h.copy()
        other["X-Dialogue-Station"] = str(1 if sid != 1 else 2)
        assert (await s.post(request(raw, headers=other))).status == 403
        invalid = body(wall, station_id=sid, device=p.STATIONS[1 if sid != 1 else 2])
        invalid_headers = h.copy()
        invalid_headers["Content-Length"] = str(len(invalid))
        invalid_headers["X-Dialogue-Signature"] = sign(key, nonce, invalid)

        async def invalid_body(_):
            return invalid

        assert (await s.post(request(invalid, headers=invalid_headers, content=NS(readexactly=invalid_body)))).status == 403
        assert (await s.post(request(raw, headers=h))).status == 204
        mono[0] += 5
    for sid in (1, 2, 10):
        uid = f"fixture{sid}" if sid != 10 else "fixture"
        out = await r.get(request(), uid, str(sid))
        doc = json.loads(out.body)["snapshot"]
        assert (doc["station_id"], doc["device"], doc["heard"][0]["text"]) == (sid, p.STATIONS[sid], f"fixture {sid}")
        assert (await r.get(request(), uid, str(1 if sid != 1 else 2))).status == 403
    mono[0] = 126
    core.expire()
    assert json.loads((await r.get(request(), "fixture1", "1")).body)["snapshot"] is None
    assert json.loads((await r.get(request(), "fixture2", "2")).body)["snapshot"]["ttl_ms"] == 4000
    assert json.loads((await r.get(request(), "fixture", "10")).body)["snapshot"]["ttl_ms"] == 9000
    off = http.CoreDialogue(core.hass, None)
    assert (await http.ChallengeView(off).post(request())).status == 403
    assert (await http.DialogueReadView(off).get(request(), "fixture", "10")).status == 403
    core.forget()
