import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, symlinkSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp as baselineApp } from '../baseline/bridge/src/app.mjs';
import { pathToFileURL } from 'node:url';

const root = process.env.FREGAT_TEST_BRIDGE_SRC
  ? pathToFileURL(process.env.FREGAT_TEST_BRIDGE_SRC.replace(/\/$/, '') + '/')
  : new URL('../out/bridge/src/', import.meta.url);
const { createApp } = await import(new URL('app.mjs', root));
const { loadConfig } = await import(new URL('config.mjs', root));

const device = '192.168.88.27-5555';
const now = 1_800_000_000_000;
const haToken = 'synthetic-bridge-credential';
const agentToken = 'synthetic-admin-credential';
const dialogueToken = randomBytes(32).toString('hex');
const bindings = [{ id: 10, device, name: 'Фикстура' }];
const row = (id, event, meta, rest = {}) => ({ id, station_id: 10, ts: now - 100, event,
  meta: JSON.stringify({ station: device, ...meta }), ...rest });
const asr = { text: 'тестовая фраза', prompt: 'hidden prompt', tools: ['hidden tool'] };
const final = { route: 'openclaw', text: 'тестовый текст к озвучке', outcome: 'executed', model: 'hidden model' };
const rows = [row(3, 'voice.final', final), row(2, 'voice.asr', asr),
  // Same millisecond, different turns and stations; no implicit pairing.
  row(4, 'voice.final', final, { station_id: 2 }), row(5, 'voice.asr', { ...asr, station: 'other' }),
  row(6, 'brain.openclaw', { text: 'hidden brain detail' }), row(7, 'agent.llm', { text: 'hidden tool' }),
  row(8, 'voice.asr', { text: 'admin simulation', traceId: 'runner-trace' }),
  row(9, 'voice.final', { text: 'legacy simulation', route: 'legacy', traceId: 'runner-trace' }),
  row(10, 'voice.final', { text: 'possible fallback', route: 'openclaw' }),
  row(11, 'voice.asr', { text: `секрет ${agentToken}` }), row(12, 'voice.asr', { text: `секрет ${haToken}` }),
  row(13, 'voice.asr', { text: 'пароль: dummy-passphrase' }), row(14, 'voice.asr', { text: 'OAuth ***' }),
  row(15, 'voice.asr', { text: '[REDACTED]' }), row(16, 'voice.asr', { text: 'older' }, { ts: now - 901_000 }),
  row(17, 'voice.asr', { text: 'future' }, { ts: now + 1 }), row(18, 'voice.asr', {}, { meta: '{invalid' }),
  row(19, 'voice.asr', { text: { nested: 'never serialize' } }),
  row(20, 'voice.final', { text: 'unverified', route: 'invented' }), row(21, 'voice.asr', { text: 'no station' }, { station_id: null }),
  row(22, 'voice.final', { ...final, text: `не выдавать ${dialogueToken}` })];

const enabled = { scopes: ['dialogue.read'], dialogueStation: `10:${device}`, dialogueToken };
const path = '/v1/stations/10/dialogue';

async function fixture(t, seed = rows, options = enabled, stations = bindings, create = createApp) {
  const called = [];
  const agent = {
    audit: async (n) => { called.push(n); return seed instanceof Error ? { ok: false, error: seed.message } : { ok: true, data: seed }; },
    stations: async () => ({ ok: true, data: stations }),
    agents: async () => ({ ok: true, data: [] }),
    config: async (id) => ({ ok: true, data: { station: id, config: { config_version: 0 } } }),
  };
  const server = http.createServer(create({ haToken, agentToken, scopes: [], subnet: '192.168.88', writesEnabled: false,
    bridgeId: 'fixture', agent, now: () => now, ...options }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = async (target, method = 'GET', token = target === path ? dialogueToken : haToken) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${target}`, { method,
      headers: token === null ? {} : { authorization: `Bearer ${token}` } });
    return [r.status, await r.json(), r.headers.get('cache-control')];
  };
  return { request, called };
}

test('only dedicated bearer on fixed station and method; no token in logs or JSON', async (t) => {
  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  t.after(() => { console.log = original; });
  const { request, called } = await fixture(t);
  const hasSecret = (text) => [haToken, agentToken, dialogueToken].some((secret) => text.includes(secret));
  for (const [url, method, token, status] of [[path, 'GET', agentToken, 401], [path, 'GET', 'bad', 401],
    [path, 'GET', haToken, 401], [path, 'GET', null, 401], [path + `?bearer=${dialogueToken}`, 'GET', null, 401],
    ['/v1/stations/2/dialogue', 'GET', dialogueToken, 403], [path + '?limit=100', 'GET', dialogueToken, 400],
    [path, 'POST', haToken, 403], [path, 'POST', dialogueToken, 401],
    ['/v1/stations/010/dialogue', 'GET', haToken, 404], ['/admin/audit', 'GET', dialogueToken, 401],
    ['/v1', 'GET', dialogueToken, 401], ['/v1/stations/10/events', 'GET', dialogueToken, 401],
    [`/${haToken}/${dialogueToken}`, 'GET', 'bad', 401]]) {
    const reply = await request(url, method, token);
    assert.equal(reply[0], status);
    assert.ok(!hasSecret(JSON.stringify(reply)));
  }
  assert.deepEqual(called, []);
  const description = (await request('/v1'))[1];
  assert.ok(description.scopes.includes('dialogue.read'));
  assert.ok(!hasSecret(JSON.stringify(description)));
  const [status, data, cache] = await request(path);
  assert.equal(status, 200);
  assert.equal(cache, 'no-store');
  assert.ok(!hasSecret(JSON.stringify(data)));
  assert.ok(!hasSecret(logs.join('\n')));
  assert.deepEqual(called, [200]);
  assert.deepEqual(data, { station_id: 10, source: 'voice_audit', openclaw_final: null,
    heard: [{ ts_ms: now - 100, text: asr.text }],
    speech: [{ ts_ms: now - 100, text: 'possible fallback' }, { ts_ms: now - 100, text: final.text }] });
});

test('scope and canonical station pin must both be explicit, options on old endpoints unchanged', async (t) => {
  assert.equal(loadConfig({}).dialogueStation, '');
  const enabledConfig = loadConfig({ HA_BRIDGE_SCOPES: 'events.read,dialogue.read', HA_BRIDGE_DIALOGUE_STATION: `10:${device}` });
  assert.equal(enabledConfig.dialogueStation, `10:${device}`);
  assert.deepEqual(enabledConfig.scopes, ['events.read', 'dialogue.read']);
  for (const options of [{}, { ...enabled, scopes: [] }, { ...enabled, dialogueStation: '10:192.168.88.027-5555' },
    { ...enabled, dialogueToken: undefined }, { ...enabled, dialogueToken: 'invalid' },
    { ...enabled, haToken: dialogueToken }, { ...enabled, agentToken: dialogueToken }]) {
    const { request, called } = await fixture(t, rows, options);
    assert.equal((await request(path))[0], 403);
    assert.equal((await request(path, 'GET', options.haToken ?? haToken))[0], 403);
    assert.ok(!(await request('/v1', 'GET', options.haToken ?? haToken))[1].scopes.includes('dialogue.read'));
    assert.deepEqual(called, []);
  }
  const options = { ...enabled, scopes: ['settings.read', 'events.read', 'dialogue.read'] };
  const baseline = await fixture(t, rows, options, bindings, baselineApp);
  const candidate = await fixture(t, rows, options);
  for (const url of ['/healthz', '/v1/stations', '/v1/catalog', '/v1/stations/2/settings', '/v1/stations/10/settings', '/v1/stations/10/events']) {
    assert.deepEqual(await candidate.request(url), await baseline.request(url), url);
  }
});

test('dedicated secret is read only from a protected regular file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dialogue-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'secret');
  const cfg = (file) => loadConfig({ HA_BRIDGE_DIALOGUE_TOKEN_FILE: file, HA_BRIDGE_DIALOGUE_TOKEN: dialogueToken });
  for (const missing of [undefined, 'relative', file, dir]) assert.equal(cfg(missing).dialogueToken, '');
  writeFileSync(file, `${dialogueToken}\n`, { mode: 0o400 });
  assert.ok(cfg(file).dialogueToken === dialogueToken);
  const link = join(dir, 'link');
  symlinkSync(file, link);
  assert.equal(cfg(link).dialogueToken, '');
  chmodSync(file, 0o644);
  assert.equal(cfg(file).dialogueToken, '');
});

test('result bounds, empty result, wrong live binding, no reflected upstream failure', async (t) => {
  const lots = Array.from({ length: 10 }, (_, n) => row(n + 1, 'voice.asr', { text: '😀'.repeat(301) }));
  lots.push(...Array.from({ length: 10 }, (_, n) => row(n + 11, 'voice.final', { text: 'а'.repeat(1001), route: 'lanes' })));
  const data = (await (await fixture(t, lots)).request(path))[1];
  assert.equal(data.heard.length, 5);
  assert.equal(data.speech.length, 5);
  assert.equal([...data.heard[0].text].length, 300);
  assert.equal(data.speech[0].text.length, 1000);
  assert.deepEqual((await (await fixture(t, [])).request(path))[1],
    { station_id: 10, source: 'voice_audit', openclaw_final: null, heard: [], speech: [] });
  assert.equal((await (await fixture(t, rows, enabled, [{ id: 10, device: 'replaced' }])).request(path))[0], 403);
  for (const bad of [new Error(agentToken), { text: agentToken }, Array(201).fill(rows[0])]) {
    const [status, body] = await (await fixture(t, bad)).request(path);
    assert.equal(status, 503);
    assert.ok(!JSON.stringify(body).includes(agentToken));
  }
});
