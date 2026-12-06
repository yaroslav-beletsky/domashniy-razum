import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import test from 'node:test';
import { coreTransport, delivery, projectedSource, start } from './sender.mjs';
import { createProjectionHandler, projectionRoute, withProjection } from '../out/bridge/src/projection-http.mjs';
import { AUTH, ORIGIN, PATH, STATIONS, signedRequest } from '../bridge/projection-protocol.mjs';
import { createApp } from '../../fregat-dialogue/baseline/bridge/src/app.mjs';

const now = 1_800_000_000_000;
const nonce = 'b'.repeat(64);
const base = '/api/station_llm/dialogue-push/v1';
const doc = { v: 1, station_id: 10, device: '192.168.88.27-5555', captured_ms: now,
  source: 'voice_audit', heard: [{ ts_ms: now - 1, text: 'synthetic' }], speech: [], openclaw_final: null };

function tmp(t) {
  const dir = mkdtempSync('/tmp/st-dialogue-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('default configuration opens no source, CA, key or network', t => {
  const file = join(tmp(t), 'config.json');
  writeFileSync(file, '{"enabled":false,"ca_file":"/does-not-exist"}', { mode: 0o600 });
  assert.equal(start(file), false);
  writeFileSync(file, '{"enabled":true,"ca_file":"/does-not-exist"}');
  assert.throws(() => start(file));
});

test('bridge projection is opt-in and requires its own raw public key', t => {
  const file = join(tmp(t), 'projection.pub');
  const config = { port: 4120, agentBaseUrl: 'http://agent:4100', agentAllow: ['agent'], agentToken: 'synthetic-only' };
  const env = { HA_DIALOGUE_PROJECTION: '1', HA_DIALOGUE_PROJECTION_PUBLIC_FILE: file };
  assert.equal(projectionRoute(config, {}), null);
  assert.equal(projectionRoute(config, env), null);
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  writeFileSync(file, Buffer.concat([raw, Buffer.alloc(1)]), { mode: 0o400 });
  assert.equal(projectionRoute(config, env), null);
  rmSync(file);
  writeFileSync(file, raw, { mode: 0o400 });
  assert.equal(typeof projectionRoute(config, env), 'function');
  assert.equal(projectionRoute({ ...config, port: 443 }, env), null);
  symlinkSync(file, `${file}.link`);
  assert.equal(projectionRoute(config, { ...env, HA_DIALOGUE_PROJECTION_PUBLIC_FILE: `${file}.link` }), null);
});

test('one delivery, exact signature; stale, wrong station and broad audit rejected', async () => {
  const keys = generateKeyPairSync('ed25519');
  const calls = [];
  let projection = doc;
  const send = delivery({ now: () => now, key: keys.privateKey, source: async () => { calls.push('source'); return projection; },
    transport: async (route, body, headers) => {
      calls.push(route);
      if (route === 'challenge') return Buffer.from(JSON.stringify({ challenge: nonce }));
      assert.equal(headers.authorization, undefined);
      assert.equal(headers['x-dialogue-challenge'], nonce);
      assert.ok(verify(null, Buffer.concat([Buffer.from(`station-llm-dialogue-v1\nPOST\n${base}/snapshot\n${nonce}\n`), body]),
        keys.publicKey, Buffer.from(headers['x-dialogue-signature'], 'hex')));
      assert.deepEqual(JSON.parse(body), doc);
    } });
  assert.deepEqual(await Promise.all([send(10), send(10)]), [true, false]);
  assert.deepEqual(calls, ['challenge', 'source', 'snapshot']);
  for (const invalid of [{ ...doc, device: 'wrong' }, { ...doc, captured_ms: now - 1 }, { ...doc, audit: [] }, [doc]]) {
    projection = invalid;
    calls.length = 0;
    assert.equal(await send(10), false);
    assert.deepEqual(calls, ['challenge', 'source']);
  }
});

test('loopback E2E: fixture-only audit → projection TLS → native sender → signed Core fixture', async t => {
  // The production server/config loader are never started. Any accidental call
  // through the real inventory/audit HTTP client must fail before network I/O.
  let forbiddenFetches = 0;
  t.mock.method(globalThis, 'fetch', () => { forbiddenFetches++; throw new Error('fixture forbids agent HTTP'); });
  let forbiddenTLS = 0;
  const allowedPorts = new Set();
  const request = https.request;
  t.mock.method(https, 'request', (options, ...args) => {
    if ((options.hostname ?? options.host) !== '127.0.0.1' || !allowedPorts.has(Number(options.port))) {
      forbiddenTLS++;
      throw new Error('fixture permits only its own loopback TLS endpoints');
    }
    return request(options, ...args);
  });
  const dir = tmp(t);
  const cert = join(dir, 'test.crt'), tlsKey = join(dir, 'test.key'), cfg = join(dir, 'openssl.cnf');
  writeFileSync(cfg, '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=wrong.invalid\n[ext]\nsubjectAltName=IP:127.0.0.1\n');
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-config', cfg, '-days', '1', '-out', cert, '-keyout', tlsKey], { stdio: 'ignore' });
  const ca = readFileSync(cert);
  const keys = generateKeyPairSync('ed25519'), other = generateKeyPairSync('ed25519');
  let time = now - 4000, reads = 0, audits = 0, wrong = false, redirect = false, oversized = false;
  const options = { key: keys.publicKey, now: () => time, capacity: 3,
    inventory: async () => { reads++; return [{ id: 10, device: wrong ? 'wrong' : doc.device }]; },
    audit: async () => { audits++; return [{ id: 1, station_id: 10, ts: now - 1, event: 'voice.asr',
      meta: JSON.stringify({ station: doc.device, text: 'synthetic', prompt: 'not exported' }) }]; } };
  let route = createProjectionHandler(options);
  time = now;
  const fallback = createApp({ haToken: 'synthetic-ha', agent: {}, registry: {}, bridgeId: 'fixture' });
  const server = https.createServer({ cert: ca, key: readFileSync(tlsKey) }, (req, res) => {
    if (redirect) { res.writeHead(307, { location: '/must-not-follow' }); res.end(); return; }
    if (oversized) { res.writeHead(200, { 'content-type': 'application/json', 'content-length': 32001 }); res.end('x'.repeat(32001)); return; }
    void withProjection(fallback, route)(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  allowedPorts.add(port);
  const origin = `https://127.0.0.1:${port}`;
  const source = projectedSource(ca, keys.privateKey, origin, () => time, '127.0.0.1');
  const cnOnly = join(dir, 'cn-only.crt');
  execFileSync('openssl', ['req', '-x509', '-key', tlsKey, '-subj', '/CN=127.0.0.1', '-days', '1', '-out', cnOnly], { stdio: 'ignore' });
  const cnCA = readFileSync(cnOnly);
  const cnServer = https.createServer({ cert: cnCA, key: readFileSync(tlsKey) }, (_req, res) => {
    assert.fail('trusted certificate without IP SAN reached the HTTP handler'); res.end();
  });
  await new Promise(resolve => cnServer.listen(0, '127.0.0.1', resolve));
  allowedPorts.add(cnServer.address().port);
  t.after(() => new Promise(resolve => cnServer.close(resolve)));
  await assert.rejects(projectedSource(cnCA, keys.privateKey, `https://127.0.0.1:${cnServer.address().port}`, () => time, '127.0.0.1')(10));
  const raw = (extra, path = PATH) => new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, path, method: 'POST', ca, agent: false,
      headers: { host: new URL(ORIGIN).host, 'content-length': 0, ...extra } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  const headers = (stamp = now, n = nonce) => ({ [AUTH[0]]: String(stamp), [AUTH[1]]: n, [AUTH[3]]: '10',
    [AUTH[2]]: sign(null, signedRequest(stamp, n, 10), keys.privateKey).toString('hex') });
  for (const token of ['synthetic-ha', 'synthetic-agent']) assert.equal(await raw({ authorization: `Bearer ${token}` }), 403);
  assert.equal(await raw(headers(), '/v1/stations'), 401);
  assert.equal(await raw(headers(), `${PATH}?station=11`), 401);
  assert.equal(await raw({ ...headers(), [AUTH[3]]: '1' }), 403);
  assert.equal(await raw({ ...headers(), [AUTH[0]]: String(now - 1) }), 403);
  await assert.rejects(projectedSource(ca, other.privateKey, origin, () => time, '127.0.0.1')(10));
  await assert.rejects(projectedSource([], keys.privateKey, origin, () => time, '127.0.0.1')(10));
  redirect = true;
  await assert.rejects(source(10));
  redirect = false;
  oversized = true;
  await assert.rejects(source(10));
  oversized = false;
  assert.equal(reads, 0);
  assert.deepEqual(await source(10), doc);
  assert.equal(await raw(headers()), 200);
  assert.equal(await raw(headers()), 403);
  wrong = true;
  assert.equal(await raw(headers(now, 'c'.repeat(64))), 503);
  assert.equal(await raw(headers(now, 'd'.repeat(64))), 503); // cache full
  assert.equal(reads, 3);
  assert.equal(audits, 2);
  route = createProjectionHandler(options);
  time += 3000;
  assert.equal(await raw(headers()), 403); // restart fence
  time--;
  assert.equal(await raw(headers(time, 'e'.repeat(64))), 403); // rollback fail closed
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  route = createProjectionHandler({ ...options, inventory: async () => {
    entered(); await hold; return [{ id: 10, device: doc.device }];
  } });
  time += 3000;
  const first = raw(headers(time, 'f'.repeat(64)));
  await ready;
  try { assert.equal(await raw(headers(time, '1'.repeat(64))), 503); }
  finally { release(); }
  assert.equal(await first, 200);
  assert.equal(await raw(headers(time, '1'.repeat(64))), 403);
  route = null;
  assert.equal(await raw(headers()), 401); // baseline Bearer gate: no projection handler

  const corePair = generateKeyPairSync('ed25519');
  let accepted = 0;
  const core = https.createServer({ cert: ca, key: readFileSync(tlsKey) }, async (req, res) => {
    const reply = (status, data) => { res.writeHead(status, data ? { 'content-type': 'application/json' } : {}); res.end(data); };
    if (req.method !== 'POST') return reply(405);
    if (req.url === `${base}/challenge`) return reply(200, JSON.stringify({ challenge: nonce }));
    if (req.url !== `${base}/snapshot` || req.headers['x-dialogue-challenge'] !== nonce) return reply(403);
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts);
    const message = Buffer.concat([Buffer.from(`station-llm-dialogue-v1\nPOST\n${base}/snapshot\n${nonce}\n`), body]);
    const signature = Buffer.from(req.headers['x-dialogue-signature'] ?? '', 'hex');
    if (!verify(null, message, corePair.publicKey, signature) || verify(null, message, keys.publicKey, signature)) return reply(403);
    const id = Number(req.headers['x-dialogue-station']);
    assert.ok(Object.hasOwn(STATIONS, id));
    assert.deepEqual(JSON.parse(body), { ...doc, captured_ms: time, station_id: id,
      device: STATIONS[id], heard: id === 10 ? doc.heard : [] });
    accepted++;
    reply(204);
  });
  await new Promise(resolve => core.listen(0, '127.0.0.1', resolve));
  allowedPorts.add(core.address().port);
  t.after(() => new Promise(resolve => core.close(resolve)));
  const transport = coreTransport(ca, { host: '127.0.0.1', ip: '127.0.0.1', source: '127.0.0.1', port: core.address().port });
  // Keep the receiver's simulated clock fixed during each pull, but set the
  // startup fence earlier than the signed timestamp.
  route = createProjectionHandler({ ...options, inventory: async () => Object.entries(STATIONS).map(([id, device]) => ({ id: +id, device })) });
  time += 3000;
  const run = delivery({ transport, source, key: corePair.privateKey, now: () => time });
  for (const id of [1, 2, 10]) assert.equal(await run(id), true);
  assert.equal(await run(3), false);
  route = null;
  assert.equal(await run(10), false);
  assert.equal(accepted, 3);
  assert.equal(forbiddenFetches, 0);
  assert.equal(forbiddenTLS, 0);
});

test('verified HTTPS: dedicated CA, SNI/name, pinned IPv4, no redirect', async t => {
  const dir = tmp(t);
  const cert = join(dir, 'test.crt');
  const key = join(dir, 'test.key');
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-subj', '/CN=ha.fixture.invalid', '-days', '1', '-out', cert, '-keyout', key], { stdio: 'ignore' });
  let count = 0;
  let redirect = false;
  const server = https.createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
    count++;
    assert.equal(req.socket.localAddress, '127.0.0.1');
    assert.equal(req.socket.remoteAddress, '127.0.0.1');
    assert.equal(req.socket.servername, 'ha.fixture.invalid');
    assert.equal(req.url, `${base}/challenge`);
    assert.equal(req.headers['content-length'], '0');
    if (redirect) { res.writeHead(307, { location: '/must-not-follow' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ challenge: nonce }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const target = { host: 'ha.fixture.invalid', port: server.address().port, ip: '127.0.0.1', source: '127.0.0.1' };
  const lookup = (_host, _opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
  const challenge = transport => transport('challenge', Buffer.alloc(0), {}, 200, 128);
  const ca = readFileSync(cert);
  assert.deepEqual(JSON.parse(await challenge(coreTransport(ca, target, lookup))), { challenge: nonce });
  await assert.rejects(challenge(coreTransport(ca, { ...target, host: 'wrong.fixture.invalid' }, lookup)));
  await assert.rejects(challenge(coreTransport(ca, { ...target, ip: '127.0.0.2' }, lookup)));
  await assert.rejects(challenge(coreTransport([], target, lookup)));
  assert.equal(count, 1);
  redirect = true;
  await assert.rejects(challenge(coreTransport(ca, target, lookup)));
  assert.equal(count, 2);
});
