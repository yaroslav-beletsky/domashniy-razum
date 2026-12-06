import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HaHomeProvider } from '../dist/home/ha.js';
import { dispatchHome, providerDeps } from '../dist/home/dispatch.js';
import { collectTools } from '../dist/mcp/registry.js';
import { AlfredLiveExecutor } from '../dist/alfred/live.js';
import { config } from '../dist/config.js';
import { HOME_DEVICES } from '../dist/home/mapping.js';
import { guardHome } from '../dist/home/guard.js';

const dir = mkdtempSync(join(tmpdir(), 'home-ha-'));
const tokenFile = join(dir, 'token');
writeFileSync(tokenFile, 'fake-test-token', { mode: 0o600 });
test.after(() => rmSync(dir, { recursive: true, force: true }));
const entity = 'light.test';
const allow = { domains: ['light'], services: ['light.turn_on', 'light.turn_off'], entities: [entity] };
function fixture(mode = 'success', stationMode = () => 'live', attributes = {}, budgetMs = 60) {
  let sends = 0, connects = 0, reads = 0;
  const denials = [];
  const stages = [], payloads = [];
  const sockets = [];
  let baseline = 'off';
  class Socket extends EventEmitter {
    addEventListener(type, fn) { this.on(type, fn); }
    message(m) { this.emit('message', { data: JSON.stringify(m) }); }
    close() { this.emit('close'); }
    send(raw) {
      const m = JSON.parse(raw);
      if (m.type === 'auth') return queueMicrotask(() => this.message({ type: 'auth_ok' }));
      let result = null;
      if (m.type === 'get_states') { reads++; result = mode === 'missing' ? [] : [{ entity_id: entity, state: baseline, attributes, last_updated: '2020-01-01T00:00:00Z' }]; }
      if (m.type === 'config/area_registry/list') result = [{ area_id: 'cabinet', name: 'Кабинет' }];
      if (m.type === 'config/device_registry/list') result = [];
      if (m.type === 'config/entity_registry/list') result = [{ entity_id: entity, area_id: 'cabinet', name: 'Лампа' }];
      if (m.type === 'call_service') {
        sends++;
        assert.equal(m.target.entity_id, entity);
        payloads.push(m.service_data);
        if (mode === 'disconnect') return queueMicrotask(() => this.close());
        if (mode === 'wrong_events') queueMicrotask(() => {
          for (const [id, updated] of [['light.other', new Date().toISOString()], [entity, '2020-01-01T00:00:00Z']]) this.message({ type: 'event', event: { event_type: 'state_changed', data: { entity_id: id, new_state: { entity_id: id, state: 'on', last_updated: updated } } } });
        });
        if (mode === 'success' || mode === 'on_only') queueMicrotask(() => this.message({ type: 'event', event: { event_type: 'state_changed', data: { entity_id: entity, new_state: { entity_id: entity, state: m.service === 'turn_on' ? 'on' : 'off', attributes: mode === 'success' ? m.service_data : {}, last_updated: new Date().toISOString() } } } }));
      }
      queueMicrotask(() => this.message({ type: 'result', id: m.id, success: true, result }));
    }
  }
  const p = new HaHomeProvider({ url: 'http://ha.invalid:8123', tokenFile, budgetMs, reconnectMs: 2, allow, stationMode,
    auditStationDenial: (id, { reason, execution }) => denials.push({ id, reason, execution }),
    auditStage: (_id, stage) => stages.push(stage),
    socket: url => { assert.equal(url, 'ws://ha.invalid:8123/api/websocket'); connects++; const s = new Socket(); sockets.push(s); queueMicrotask(() => s.message({ type: 'auth_required' })); return s; },
    fetch: async (url, opts) => {
      assert.equal(opts.method, 'GET');
      const state = { entity_id: entity, state: baseline };
      const path = new URL(url).pathname;
      assert.ok(path === '/api/states' || path === `/api/states/${entity}`);
      return Response.json(path === '/api/states' ? [state] : state);
    }, log: () => {} });
  return { p, denials, stages, payloads, sockets, count: () => sends, connects: () => connects, reads: () => reads, on: () => { baseline = 'on'; } };
}
test('shadow and dry_run do not write; shadow can still read state', async () => {
  const f = fixture('success', id => id === 1 ? 'shadow' : 'dry_run', {}, 500);
  try {
    for (const id of [1, 2]) {
      const { outcome, reason, execution } = await f.p.call(entity, 'turn_on', {}, `trial-${id}`, id);
      assert.deepEqual({ outcome, reason, execution }, { outcome: 'rejected', reason: 'station_dry_run', execution: 'dry_run' });
    }
    assert.ok(f.connects() > 0, 'admission checks capabilities without writing');
    assert.equal((await f.p.readState(entity)).state, 'off');
    assert.equal(f.reads(), 2);
    assert.equal(f.count(), 0);
    assert.deepEqual(f.denials, [1, 2].map(id => ({ id, reason: 'station_dry_run', execution: 'dry_run' })));
  } finally { f.p.close(); }
});
test('missing identity, invalid mode or failed mode lookup deny HA writes', async () => {
  const f = fixture('success', id => { if (id === 3) throw Error('lookup'); return id === 2 ? 'invalid' : undefined; });
  try {
    for (const id of [undefined, 1, 2, 3]) {
      const { outcome, reason, execution } = await f.p.call(entity, 'turn_on', {}, `unknown-${id}`, id);
      assert.deepEqual({ outcome, reason, execution }, { outcome: 'rejected', reason: 'station_mode_unknown', execution: 'none' });
    }
    assert.equal(f.count(), 0);
    assert.deepEqual(f.denials, [undefined, 1, 2, 3].map(id => ({ id, reason: 'station_mode_unknown', execution: 'none' })));
  } finally { f.p.close(); }
});
test('dispatcher reaches provider guard in shadow and says the command was not sent', async () => {
  const f = fixture('success', () => 'shadow');
  try {
    const r = await dispatchHome('включи свет', 'Кабинет', providerDeps(f.p, 1));
    assert.equal(r.outcome, 'simulated');
    assert.equal(r.reason, 'station_dry_run');
    assert.equal(r.execution, 'dry_run');
    assert.match(r.text, /проба, ничего не меняла/i);
    assert.equal(f.count(), 0);
    assert.deepEqual(f.denials, [{ id: 1, reason: 'station_dry_run', execution: 'dry_run' }]);
  } finally { f.p.close(); }
});
test('provider rechecks mode after awaiting the baseline and before sending', async () => {
  const f = fixture('success', () => f.reads() ? 'shadow' : 'live');
  try {
    const r = await f.p.call(entity, 'turn_on', {}, 'changed', 1);
    assert.equal(f.reads(), 1);
    assert.equal(r.reason, 'station_dry_run');
    assert.equal(f.count(), 0);
  } finally { f.p.close(); }
});
test('both legacy home tools are absent even with wildcard or stale explicit permission', async () => {
  for (const allowed of [['*'], ['builtin__home', 'builtin__smart_home']]) {
    const tools = await collectTools({ tools_enabled: JSON.stringify(allowed) });
    assert.ok(!tools.some(t => ['builtin__home', 'builtin__smart_home'].includes(t.function.name)));
  }
});
test('Alfred station write cannot fall back to local or Yandex for an unmapped device', async () => {
  const audits = [];
  const ex = new AlfredLiveExecutor({
    local: { handles: () => assert.fail('local fallback consulted') },
    action: async () => assert.fail('cloud write attempted'),
    auditFn: (event,meta) => audits.push({event,meta}),
  });
  for (const [stationId,id] of [[1,'from-station'],[undefined,'direct']]) {
    const result = await ex.execute({ deviceId: 'unmapped-fixture', action: 'turn_on', stationId, operation_id:id });
    assert.equal(result.outcome, 'rejected');
    assert.equal(result.reason, 'not_found');
    assert.equal(audits.at(-1).event,'alfred.live');
    assert.equal(audits.at(-1).meta.operation_id,id);
    assert.equal(audits.at(-1).meta.reason_code,'not_found');
  }
});
test('all four actions recheck mode; redelivery returns the original result, never sends', async () => {
  for (const [action, value] of [['turn_on', undefined], ['turn_off', undefined], ['set_brightness', 50], ['set_color', 'blue']]) {
    for (const sendMode of ['shadow', 'dry_run', 'invalid']) {
      let mode = 'live', checks = 0;
      const f = fixture('success', () => { checks++; return f.reads() ? mode : 'live'; }, { supported_color_modes: ['rgb'] });
      try {
        f.on();
        mode = sendMode;
        const id = `${action}-${sendMode}`;
        const first = await f.p.call(entity, action, value, id, 1);
        assert.equal(first.reason, sendMode === 'invalid' ? 'station_mode_unknown' : 'station_dry_run');
        assert.equal(checks, 2);
        mode = 'live';
        assert.deepEqual(await f.p.call(entity, action, value, id, 1), first);
        assert.equal(checks, 3);
        assert.equal(f.count(), 0);
        assert.deepEqual(f.stages.map(s => s.phase), ['guard_decided']);
      } finally { f.p.close(); }
    }
  }
});
test('brightness and color use server-built payload and verify attributes, not just on', async () => {
  for (const [action, value, data] of [['set_brightness', 50, { brightness: 128 }], ['set_color', 'blue', { rgb_color: [0, 0, 255] }]]) {
    for (const mode of ['success', 'on_only']) {
      let stationMode = 'live';
      const f = fixture(mode, () => stationMode, { supported_color_modes: ['rgb'] });
      try {
        const id = `${action}-${mode}`;
        const result = await f.p.call(entity, action, value, id, 1);
        assert.equal(result.outcome, mode === 'success' ? 'executed' : 'unconfirmed');
        assert.deepEqual(f.payloads, [data]);
        assert.deepEqual(f.stages.map(s => [s.operation_id, s.phase]), ['guard_decided', 'ha_dispatched', mode === 'success' ? 'state_verified' : 'execution_unconfirmed'].map(p => [id, p]));
        stationMode = 'invalid';
        assert.deepEqual(await f.p.call(entity, action, value, id, 1), result);
        assert.equal(f.count(), 1);
      } finally { f.p.close(); }
    }
  }
});
test('HS lamps confirm from their active color attribute, not stale RGB or on alone', () => {
  const plan = guardHome(entity, 'set_color', 'blue', { state: 'off', attributes: { supported_color_modes: ['hs'] } });
  const observed = attributes => plan.matches({ state: 'on', attributes: { color_mode: 'hs', ...attributes } });
  assert.equal(observed({ hs_color: [240, 100] }), true);
  assert.equal(observed({ hs_color: [0, 100], rgb_color: [0, 0, 255] }), false);
  assert.equal(observed({}), false);
});
test('power-only lamp refuses brightness and color without sending a substitute action', async () => {
  const f = fixture('success', () => 'live', {supported_color_modes: ['onoff']});
  try {
    for (const [action,value] of [['set_brightness',50],['set_color','blue']]) {
      assert.equal((await f.p.call(entity,action,value,`unsupported-${action}`,1)).reason,'unsupported_action');
    }
    assert.equal(f.count(),0);
  } finally {f.p.close();}
});
test('provider itself refuses both reads and writes for protected parent metadata', async () => {
  const f = fixture();
  try {
    const catalog = { areas: [], devices: [{ id: 'vehicle', name: 'Машина' }], entities: [{ entity_id: entity, name: '开关', device_id: 'vehicle' }] };
    f.p.readCatalogOnce = async () => catalog;
    f.p.catalogLease = async () => ({ catalog, current: () => true });
    assert.equal(await f.p.readState(entity), null);
    assert.equal((await f.p.call(entity, 'turn_on', undefined, 'car', 1)).reason, 'safety_denied');
    assert.equal(f.count(), 0);
  } finally { f.p.close(); }
});
test('fresh exact state_changed executes; accepted alone never confirms', async () => {
  const f = fixture();
  try { assert.equal((await f.p.call(entity, 'turn_on', {}, 'success', 1)).outcome, 'executed'); assert.equal(f.count(), 1); }
  finally { f.p.close(); }
});
test('catalog retries one disconnected socket and sends only read commands', async () => {
  for (const recover of [true, false]) {
    let attempts = 0;
    const p = new HaHomeProvider({ url:'http://ha.invalid', tokenFile, budgetMs:200, allow, socket: () => {
      const attempt = ++attempts;
      const ws = new EventEmitter();
      ws.addEventListener = ws.on;
      ws.close = () => ws.emit('close');
      const message = m => ws.emit('message', {data:JSON.stringify(m)});
      ws.send = raw => {
        const m = JSON.parse(raw);
        if (m.type === 'auth') return queueMicrotask(() => message({type:'auth_ok'}));
        assert.match(m.type, /^config\/(area|device|entity)_registry\/list$/);
        queueMicrotask(() => message({type:'result',id:m.id,success:true,result:[]}));
      };
      queueMicrotask(() => attempt === 1 || !recover ? ws.close() : message({type:'auth_required'}));
      return ws;
    }});
    try {
      if (recover) assert.deepEqual(await p.readCatalog(), {areas:[],devices:[],entities:[]});
      else await assert.rejects(p.readCatalog(), /ha_connect_failed/);
      assert.equal(attempts, 2);
    } finally { p.close(); }
  }
});
test('baseline target is no_op, no call_service', async () => {
  const f = fixture(); f.on();
  try { assert.equal((await f.p.call(entity, 'turn_on', {}, 'noop', 1)).outcome, 'no_change'); assert.equal(f.count(), 0); }
  finally { f.p.close(); }
});
test('accepted with no state event → unconfirmed; same opId never replays', async () => {
  const f = fixture('timeout');
  try {
    const r = await f.p.call(entity, 'turn_on', {}, 'timeout', 1);
    assert.equal(r.outcome, 'unconfirmed');
    assert.deepEqual(await f.p.call(entity, 'turn_on', {}, 'timeout', 1), r);
    assert.equal((await f.p.call(entity, 'turn_on', {}, 'new-id', 1)).reason, 'previous_operation_unconfirmed');
    assert.equal(f.count(), 1);
  } finally { f.p.close(); }
});
test('stale and foreign state_changed cannot confirm', async () => {
  const f = fixture('wrong_events');
  try { assert.equal((await f.p.call(entity, 'turn_on', {}, 'wrong', 1)).outcome, 'unconfirmed'); assert.equal(f.count(), 1); }
  finally { f.p.close(); }
});
test('direct state read with a valid catalog uses only targeted GET REST, unknown is null', async () => {
  let calls = 0;
  const p = new HaHomeProvider({ url: 'http://ha.invalid', tokenFile, budgetMs: 10, allow,
    socket: () => { throw new Error('offline'); }, log: () => {},
    fetch: async (url, opts) => {
      calls++; assert.equal(opts.method, 'GET');
      assert.equal(new URL(url).pathname, '/api/states/light.test');
      return new Response(JSON.stringify({ entity_id: entity, state: 'off', last_updated: '2020-01-01T00:00:00Z' }));
    },
  });
  p.catalogLease = async () => ({ catalog: { areas: [], devices: [], entities: [{ entity_id: entity }] }, current: () => true });
  try { assert.equal((await p.readState(entity)).state, 'off'); assert.equal(await p.readState('lock.unknown'), null); assert.equal(calls, 1); }
  finally { p.close(); }
});
test('disconnect reconnects subscription but never replays call', async () => {
  const f = fixture('disconnect');
  try {
    const r = await f.p.call(entity, 'turn_on', {}, 'disconnect', 1);
    assert.equal(r.outcome, 'unconfirmed');
    assert.ok(f.connects() >= 2);
    assert.equal(f.count(), 1);
    assert.deepEqual(await f.p.call(entity, 'turn_on', {}, 'disconnect', 1), r);
  } finally { f.p.close(); }
});
test('unknown entity, arbitrary service and object payload cannot write', async () => {
  const f = fixture();
  try {
    for (const [e, s, data, id] of [['light.other', 'turn_on', {}, 'a'], [entity, 'toggle', {}, 'b'], [entity, 'turn_on', { entity_id: 'all' }, 'c']]) assert.equal((await f.p.call(e, s, data, id, 1)).outcome, 'rejected');
    assert.equal(f.count(), 0);
  } finally { f.p.close(); }
});
test('unknown entity is unavailable, no mutation', async () => {
  const f = fixture('missing');
  try { assert.equal((await f.p.call(entity, 'turn_on', {}, 'missing', 1)).outcome, 'unavailable'); assert.equal(f.count(), 0); }
  finally { f.p.close(); }
});
test('concurrent dedup and entity single-flight; opId conflict rejected', async () => {
  const f = fixture('timeout');
  try {
    const a = f.p.call(entity, 'turn_on', {}, 'same', 1);
    const b = f.p.call(entity, 'turn_on', {}, 'same', 1);
    const busy = await f.p.call(entity, 'turn_off', {}, 'different', 1);
    assert.equal(busy.reason, 'entity_busy');
    assert.equal((await f.p.call(entity, 'turn_off', {}, 'same', 1)).reason, 'operation_id_conflict');
    assert.deepEqual(await a, await b); assert.equal(f.count(), 1);
    assert.equal(f.p.operations.audit.length, 2);
  } finally { f.p.close(); }
});
test('Alfred with HA disabled still refuses to fall back; mapped writes go only to HA', async () => {
  const saved = config.homeProvider;
  HOME_DEVICES.test = { entity_id: entity, active_provider: 'ha' };
  let cloud = 0, local = 0, home = 0;
  const executor = () => new AlfredLiveExecutor({
    local: { handles: () => { local++; return false; }, execute: async () => { throw new Error('local'); } },
    action: async () => { cloud++; return { accepted: true, unreachable: false }; },
    readback: async () => ({ on: true, offline: false, at: Date.now() }),
    home: { capabilities: () => ({}), readState: async () => null, call: async () => { home++; return { outcome: 'unavailable', reason: 'empty_ha', operation_id: 'id', ms: 0 }; } },
  });
  try {
    config.homeProvider = 'off';
    assert.equal((await executor().execute({ deviceId: 'test', action: 'turn_on' })).reason, 'ha_unavailable');
    assert.equal(home, 0); assert.equal(cloud, 0); assert.equal(local, 0);
    config.homeProvider = 'ha';
    const e = executor();
    assert.equal((await e.execute({ deviceId: 'test', action: 'turn_on', operation_id: 'id' })).outcome, 'unavailable');
    assert.equal(await e.probe('test'), null);
    assert.equal(home, 1); assert.equal(cloud, 0); assert.equal(local, 0);
  } finally { config.homeProvider = saved; delete HOME_DEVICES.test; }
});
