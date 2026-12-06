import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { HaCatalogSync, HA_READ_COMMANDS, HA_REGISTRY_EVENTS } from '../dist/home/catalog-sync.js';
import { HaHomeProvider } from '../dist/home/ha.js';
import { dispatchHome, providerDeps } from '../dist/home/dispatch.js';
import { HomeQuery } from '../dist/home/query.js';

const entity = 'sensor.pressure';
const light = 'light.desk';
const room = 'Кабинет';
const sensorQuery = 'Какое давление в кабинете?';
const rows = (state = '1015') => [{ entity_id: entity, state, attributes: { device_class: 'pressure', unit_of_measurement: 'hPa' } }];
function fixture(t, ttlMs = 5_000, heartbeat = false) {
  const sockets = [];
  let auto = true;
  let deviceName = 'Датчик климата';
  let listHook = () => {};
  let baselineHook = () => {};
  let baselineAttributes = {};
  let rest = async () => Response.json(rows());
  let clock = 0;
  const catalog = () => [[{ area_id: 'office', name: room }], [{ id: 'dev', name: deviceName, area_id: 'office' }],
    [{ entity_id: entity, device_id: 'dev', name: 'Барометр' }, { entity_id: light, name: 'Лампа', area_id: 'office' }]];
  class Socket extends EventEmitter {
    sent = [];
    closes = 0;
    addEventListener(type, fn) { this.on(type, fn); }
    message(m) { this.emit('message', { data: JSON.stringify(m) }); }
    answer(m, result, success = true) { this.message({ type: 'result', id: m.id, success, result }); }
    event(index) { this.message({ id: index + 1, type: 'event', event: { event_type: HA_REGISTRY_EVENTS[index] } }); }
    close() { this.closes++; this.emit('close'); }
    send(data) {
      const m = JSON.parse(data);
      this.sent.push(m);
      if (auto) queueMicrotask(() => {
        if (m.type === 'auth') this.message({ type: 'auth_ok' });
        else if (m.type === 'subscribe_events') this.answer(m);
        else if (m.type === 'get_states') {
          baselineHook();
          this.answer(m, [{ entity_id: light, state: 'off', attributes: baselineAttributes, last_updated: '2020-01-01T00:00:00Z' }]);
        }
        else if (m.type === 'call_service') this.close(); // ambiguous result, never replay
        else { listHook(this, m); this.answer(m, catalog()[HA_READ_COMMANDS.indexOf(m.type)]); }
      });
    }
  }
  const socket = () => {
    const ws = new Socket();
    if (heartbeat) ws.heartbeat = {
      ping: nonce => ws.emit('ping', nonce),
      onPong: fn => ws.on('pong', fn),
      terminate: () => { ws.emit('terminated'); ws.close(); },
    };
    sockets.push(ws);
    if (auto) queueMicrotask(() => ws.message({ type: 'auth_required' }));
    return ws;
  };
  const sync = new HaCatalogSync({ socket, token: () => 'fixture-token', budgetMs: 200, ttlMs,
    debounceMs: 5, reconnectMs: heartbeat ? 10_000 : 20, now: () => clock, random: () => 0,
    pingMs: 25, pongMs: 75 });
  t.after(() => sync.close());
  const dir = mkdtempSync(join(tmpdir(), 'catalog-sync-'));
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, 'fixture-token');
  const provider = new HaHomeProvider({ url: 'http://ha.invalid', socket, tokenFile, budgetMs: 500, opsDir: dir,
    fetch: (url, opts) => { assert.equal(new URL(url).pathname, '/api/states'); assert.equal(opts.method, 'GET'); return rest(); },
    stationMode: () => 'live', log() {} });
  // Use the fixture clock and debounce for both the dispatcher and the provider's final generation check.
  provider.catalogLease = (ms, signal) => sync.acquire(ms, signal);
  t.after(() => { provider.close(); rmSync(dir, { recursive: true, force: true }); });
  return { sockets, sync, catalog, provider, manual: () => { auto = false; }, auto: () => { auto = true; },
    clock: ms => { clock = ms; }, rename: name => { deviceName = name; }, onList: fn => { listHook = fn; },
    onBaseline: fn => { baselineHook = fn; }, baselineAttributes: a => { baselineAttributes = a; }, rest: fn => { rest = fn; } };
}
const lease = f => f.sync.acquire(150);
const flush = () => new Promise(resolve => setImmediate(resolve));
const lists = ws => ws.sent.filter(m => HA_READ_COMMANDS.includes(m.type));
function authenticate(ws) { ws.message({ type: 'auth_required' }); ws.message({ type: 'auth_ok' }); return ws.sent.slice(1, 4); }
function answerBatch(ws, batch, catalog) { for (const [i, m] of batch.entries()) ws.answer(m, catalog[i]); }

test('heartbeat accepts only the matching pong; missing pong revokes the lease and terminates', async t => {
  const f = fixture(t, 5_000, true);
  const pinned = await lease(f), ws = f.sockets[0];
  let probes = 0;
  ws.on('ping', nonce => {
    if (++probes === 1) ws.emit('pong', nonce);
    else ws.emit('pong', Buffer.alloc(8));
  });
  await new Promise((resolve, reject) => {
    const limit = setTimeout(() => reject(new Error('heartbeat did not terminate')), 1000);
    ws.once('terminated', () => { clearTimeout(limit); resolve(); });
  });
  assert.equal(probes, 2);
  assert.equal(pinned.current(), false);
  await assert.rejects(lease(f), /ha_disconnected/);
  ws.emit('pong', Buffer.alloc(8));
  await sleep(50);
  assert.equal(probes, 2);
  assert.equal(f.sockets.length, 1);
});

test('heartbeat never extends the catalog TTL; close stops a pending heartbeat', async t => {
  const f = fixture(t, 5_000, true);
  const pinned = await lease(f), ws = f.sockets[0];
  let probes = 0, terminated = false;
  ws.on('terminated', () => { terminated = true; });
  ws.on('ping', nonce => { if (++probes === 1) ws.emit('pong', nonce); });
  await new Promise((resolve, reject) => {
    const limit = setTimeout(() => reject(new Error('second ping missing')), 1000);
    const check = () => { if (probes === 2) { clearTimeout(limit); ws.off('ping', check); resolve(); } };
    ws.on('ping', check);
  });
  f.clock(5_000);
  assert.equal(pinned.current(), false);
  f.sync.close();
  await sleep(100);
  assert.equal(probes, 2);
  assert.equal(terminated, false);
  assert.equal(ws.closes, 1);
});

test('all three subscriptions precede a complete snapshot; hot reads keep one WS and get fresh REST', async t => {
  const f = fixture(t); f.manual();
  const pending = lease(f), ws = f.sockets[0], subs = authenticate(ws);
  assert.deepEqual(subs.map(m => m.event_type), HA_REGISTRY_EVENTS);
  subs.slice(0, 2).forEach(m => ws.answer(m));
  assert.equal(lists(ws).length, 0);
  ws.answer(subs[2]); answerBatch(ws, lists(ws), f.catalog());
  assert.ok((await pending).current());
  let count = 0;
  f.rest(async () => Response.json(rows(String(1015 + count++))));
  const deps = providerDeps(f.provider, 1);
  assert.equal((await dispatchHome(sensorQuery, room, deps)).text, '1015 hPa.');
  assert.equal((await dispatchHome(sensorQuery, room, deps)).text, '1016 hPa.');
  assert.equal(count, 2);
  assert.equal(f.sockets.length, 1);
  assert.equal(lists(ws).length, 3);
});

test('events during load discard the generation and coalesce; late result cannot publish', async t => {
  const f = fixture(t); f.manual();
  const pending = lease(f), ws = f.sockets[0];
  authenticate(ws).forEach(m => ws.answer(m));
  const first = lists(ws), old = f.catalog();
  ws.answer(first[0], old[0]); ws.answer(first[1], old[1]);
  f.rename('Машина'); ws.event(0); ws.event(1); ws.event(2);
  ws.answer(first[2], old[2]);
  let published = false; void pending.then(() => { published = true; });
  await flush(); assert.equal(published, false);
  await sleep(20);
  const second = lists(ws).slice(3);
  assert.equal(second.length, 3);
  ws.answer(first[2], old[2]);
  await flush(); assert.equal(published, false);
  answerBatch(ws, second, f.catalog());
  assert.equal((await pending).catalog.devices[0].name, 'Машина');
  assert.equal(f.sockets.length, 1);
});

test('disconnect after second registry with working REST fails closed; old socket ignored, one new session recovers', async t => {
  const f = fixture(t);
  const prior = await lease(f), ws = f.sockets[0];
  let rest = 0, release;
  const entered = new Promise(resolve => {
    f.rest(async () => { rest++; return new Promise(r => { release = value => r(Response.json(value)); resolve(); }); });
  });
  const pending = dispatchHome(sensorQuery, room, providerDeps(f.provider, 1));
  await entered;
  f.manual(); ws.event(0);
  await sleep(20);
  const batch = lists(ws).slice(3), data = f.catalog();
  assert.equal(batch.length, 3);
  ws.answer(batch[0], data[0]); ws.answer(batch[1], data[1]); ws.close();
  assert.equal(prior.current(), false);
  ws.answer(batch[2], data[2]);
  release(rows());
  const result = await pending;
  assert.deepEqual([rest,result.reason,result.entity,result.haRead[0].code], [1,'ha_unavailable',undefined,'ha_catalog_changed']);
  assert.equal(result.haRead[1].code, 'ok');
  await assert.rejects(lease(f), /ha_disconnected/);
  f.auto(); await sleep(25);
  const restored = await lease(f);
  assert.ok(restored.current());
  assert.notEqual(restored, prior);
  assert.equal(f.sockets.length, 2);
});

test('privacy revoked while REST is pending: no stale reading or choices on either route', async t => {
  const f = fixture(t);
  await lease(f);
  const releases = [];
  const states = () => new Promise(resolve => releases.push(resolve));
  f.rest(async () => Response.json(await states()));
  const query = new HomeQuery({ lease: () => lease(f), states: ms => f.provider.readVoiceStates(ms) });
  const args = { what: 'state', area: room, name: 'Барометр' };
  const pending = [dispatchHome(sensorQuery, room, providerDeps(f.provider, 1)), query.run(args, 150), query.run({ what: 'devices', area: room }, 150)];
  await flush(); assert.equal(releases.length, 3);
  f.rename('Машина'); f.sockets[0].event(1);
  await lease(f); // even if the new generation is already ready, the old one is invalid
  releases.forEach(fn => fn(rows()));
  const [voice, a, b] = await Promise.all(pending);
  assert.deepEqual([voice.reason,voice.entity,voice.choices], ['ha_unavailable',undefined,undefined]);
  for (const r of [a,b]) { assert.equal(r.outcome, 'unavailable'); assert.doesNotMatch(r.text, /Машина|Барометр|1015/); }
  f.rest(async () => Response.json(rows()));
  const denied = await dispatchHome(sensorQuery, room, providerDeps(f.provider, 1));
  assert.deepEqual([denied.reason,denied.entity,denied.text], ['safety_denied',undefined,'Такого устройства не нашла.']);
});

test('TTL rejects an in-flight REST result even before the expiry timer runs', async t => {
  const f = fixture(t); const first = await lease(f);
  f.rest(async () => { f.clock(5_000); return Response.json(rows()); });
  assert.equal((await dispatchHome(sensorQuery, room, providerDeps(f.provider, 1))).reason, 'ha_unavailable');
  assert.equal(first.current(), false);
});

test('TTL reloads all registries on the same connection', async t => {
  const f = fixture(t, 35);
  const first = await lease(f);
  const ws = f.sockets[0];
  f.manual(); f.clock(35);
  const pending = lease(f);
  await sleep(55);
  assert.equal(first.current(), false);
  const batch = lists(ws).slice(3);
  assert.equal(batch.length, 3);
  answerBatch(ws, batch, f.catalog());
  assert.ok((await pending).current());
  assert.equal(f.sockets.length, 1);
});

test('REST permission denial while pending cannot return a value or trigger a retry', async t => {
  const f = fixture(t);
  await lease(f);
  let release, requests = 0;
  f.rest(() => { requests++; return new Promise(resolve => { release = resolve; }); });
  const pending = dispatchHome(sensorQuery, room, providerDeps(f.provider, 1));
  await flush();
  release(new Response(null, { status: 403 }));
  const r = await pending;
  assert.deepEqual([r.reason, r.entity, r.choices, requests], ['ha_unavailable', undefined, undefined, 1]);
  assert.equal(r.haRead[1].code, 'ha_unauthorized');
});

test('full REST data stays in the provider and privacy flags survive projection', async t => {
  const f = fixture(t);
  f.rest(async () => Response.json([{ entity_id: entity, state: '1015', attributes: {
    device_class: 'pressure', unit_of_measurement: 'hPa', latitude: 12.34, unknown_private_attribute: 'not-for-audit',
  } }]));
  assert.deepEqual(await f.provider.readVoiceStates(100), [{ entity_id: entity, state: '1015',
    attributes: { latitude: true, device_class: 'pressure', unit_of_measurement: 'hPa' } }]);
  const r = await dispatchHome(sensorQuery, room, providerDeps(f.provider, 1));
  assert.equal(r.reason, 'safety_denied');
  assert.equal(r.entity, undefined);
});

test('HA light group keeps only the membership marker and cannot be written as one lamp', async t => {
  const f = fixture(t);
  const attributes = { entity_id: ['light.member_one', 'light.member_two'] };
  f.rest(async () => Response.json([{ entity_id: light, state: 'off', attributes }]));
  assert.deepEqual(await f.provider.readVoiceStates(100), [{ entity_id: light, state: 'off', attributes: { entity_id: true } }]);
  const deps = providerDeps(f.provider, 1);
  assert.equal((await dispatchHome('включи свет', room, deps)).reason, 'not_found');
  f.baselineAttributes(attributes);
  const result = await f.provider.call(light, 'turn_on', undefined, 'group-is-not-one-lamp', 1);
  assert.equal(result.reason, 'unsupported_action');
  assert.equal(f.sockets.flatMap(ws => ws.sent).filter(m => m.type === 'call_service').length, 0);
});

test('write rejects a live target rename even if the registry event has not arrived yet', async t => {
  const f = fixture(t);
  await lease(f);
  f.provider.readCatalogOnce = async () => ({ areas: [], devices: [], entities: [{ entity_id: light, name: 'Стол', area_id: 'office' }] });
  const r = await f.provider.call(light, 'turn_on', undefined, 'renamed', 1);
  assert.deepEqual([r.outcome, r.reason], ['unavailable', 'catalog_changed']);
  assert.equal(f.sockets.flatMap(ws => ws.sent).filter(m => m.type === 'call_service').length, 0);
});

test('subscription refusal cannot fall back to a partial catalog; close cancels reconnect', async t => {
  const f = fixture(t); f.manual();
  const pending = lease(f), ws = f.sockets[0], subs = authenticate(ws);
  ws.answer(subs[0]); ws.answer(subs[1]); ws.answer(subs[2], undefined, false);
  await assert.rejects(pending, /ha_request_failed/);
  assert.equal(lists(ws).length, 0);
  f.sync.close(); await sleep(25);
  assert.equal(f.sockets.length, 1);
  await assert.rejects(lease(f), /ha_disconnected/);
});

test('write is forbidden without live metadata or if generation changes during baseline; unknown result not replayed', async t => {
  const f = fixture(t); const p = f.provider;
  await lease(f);
  p.readCatalogOnce = async () => { throw Error('ha_disconnected'); };
  const missing = await p.call(light, 'turn_on', undefined, 'missing-meta', 1);
  assert.equal(missing.outcome, 'unavailable');
  delete p.readCatalogOnce;
  f.onBaseline(() => { f.sockets[0].event(2); });
  const changed = await p.call(light, 'turn_on', undefined, 'changed-during-baseline', 1);
  assert.deepEqual([changed.outcome, changed.reason], ['unavailable', 'catalog_changed']);
  assert.equal(f.sockets.flatMap(ws => ws.sent).filter(m => m.type === 'call_service').length, 0);
  f.onBaseline(() => {});
  await lease(f);
  const first = await p.call(light, 'turn_on', undefined, 'sent-once', 1);
  assert.equal(first.outcome, 'unconfirmed');
  assert.deepEqual(await p.call(light, 'turn_on', undefined, 'sent-once', 1), first);
  assert.equal(f.sockets.flatMap(ws => ws.sent).filter(m => m.type === 'call_service').length, 1);
});

test('write never sends if the pinned generation changes during live registry recheck', async t => {
  const f = fixture(t);
  const pinned = await lease(f);
  let invalidated = false;
  f.onList((ws, m) => {
    if (ws === f.sockets[0] || m.type !== HA_READ_COMMANDS[1]) return;
    assert.ok(pinned.current());
    f.sockets[0].event(2);
    invalidated = !pinned.current();
  });
  const r = await f.provider.call(light, 'turn_on', undefined, 'changed-during-live-check', 1);
  assert.equal(invalidated, true);
  assert.deepEqual(lists(f.sockets[1]).map(m => m.type), HA_READ_COMMANDS);
  assert.deepEqual([r.outcome, r.reason], ['unavailable', 'catalog_changed']);
  assert.equal(f.sockets.flatMap(ws => ws.sent).filter(m => m.type === 'call_service').length, 0);
});
