import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AlfredStateProbe, _setStateProbeForTests } from '../dist/alfred/observe.js';
import { alfredHandle } from '../dist/alfred/service.js';
import { drainBackground } from '../dist/background.js';
import { db } from '../dist/db.js';

const DEV = 'probe-test-device-0001';
const T0 = 1_700_000_000_000;

const okDevice = (on = true, lastUpdatedSec) => ({
  id: DEV,
  name: 'Лампа',
  type: 'devices.types.light',
  state: 'online',
  capabilities: [
    {
      type: 'devices.capabilities.on_off',
      state: { instance: 'on', value: on, ...(lastUpdatedSec !== undefined ? { last_updated: lastUpdatedSec } : {}) },
    },
  ],
});

/** Probe с управляемыми часами, записью вызовов и перехватом audit. */
function makeProbe(over = {}) {
  let t = T0;
  const calls = [];
  const audits = [];
  const impl = over.fetchDevice ?? (async () => okDevice(true));
  const probe = new AlfredStateProbe({
    fetchDevice: async (id, timeoutMs) => {
      calls.push({ id, timeoutMs });
      return impl(id, timeoutMs);
    },
    now: () => t,
    auditFn: (event, meta) => audits.push({ event, meta }),
    cfg: { enabled: true, deviceId: DEV, timeoutMs: 500, ttlMs: 30_000, negTtlMs: 5_000, minIntervalMs: 1_000, ...over.cfg },
  });
  return { probe, calls, audits, advance: (ms) => (t += ms), now: () => t };
}

const lastProbeAudit = () =>
  db.prepare("select meta from audit where event = 'alfred.state_probe' order by id desc limit 1").get();

// ---------- unit: сам probe ----------

test('probe: default off — ни одного сетевого обращения', async () => {
  const off = makeProbe({ cfg: { enabled: false } });
  off.probe.observe(DEV);
  const noDevice = makeProbe({ cfg: { deviceId: '' } });
  noDevice.probe.observe(DEV);
  await drainBackground();
  assert.equal(off.calls.length, 0);
  assert.equal(off.audits.length, 0);
  assert.equal(noDevice.calls.length, 0);
});

test('probe: allowlist ровно одного id; группы и чужие id не читаются', async () => {
  const { probe, calls } = makeProbe();
  probe.observe('some-other-device');
  probe.observe(`group:${DEV}`);
  probe.observe(null);
  probe.observe(undefined);
  await drainBackground();
  assert.equal(calls.length, 0);
  probe.observe(DEV);
  await drainBackground();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, DEV);
  assert.ok(calls[0].timeoutMs > 0 && calls[0].timeoutMs <= 500, 'bounded timeout проброшен');
});

test('probe: ok-чтение — at и lastChangeAt хранятся раздельно, audit обезличен', async () => {
  const lastSec = Math.floor(T0 / 1000) - 120; // провайдерское время в секундах
  const { probe, audits } = makeProbe({ fetchDevice: async () => okDevice(true, lastSec) });
  probe.observe(DEV);
  await drainBackground();
  const st = probe.get(DEV);
  assert.deepEqual(st, { on: true, at: T0 });
  const rec = probe.peek(DEV);
  assert.equal(rec.outcome, 'ok');
  assert.equal(rec.at, T0, 'at — момент нашего ответа');
  assert.equal(rec.lastChangeAt, lastSec * 1000, 'lastChangeAt — last_updated устройства в мс');
  assert.ok(rec.lastChangeAt < rec.at, 'метки не смешаны');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].event, 'alfred.state_probe');
  const meta = audits[0].meta;
  assert.equal(meta.dev, createHash('sha256').update(DEV).digest('hex').slice(0, 12));
  assert.notEqual(meta.dev, DEV, 'сырой deviceId не пишется');
  assert.equal(meta.on, true);
  assert.equal(meta.outcome, 'ok');
  assert.ok(!('text' in meta), 'сырой текст не пишется');
});

test('probe: offline-устройство — unknown, свежий HTTP не доказательство', async () => {
  const { probe } = makeProbe({ fetchDevice: async () => ({ ...okDevice(true), state: 'offline' }) });
  probe.observe(DEV);
  await drainBackground();
  assert.equal(probe.get(DEV), null);
  assert.equal(probe.peek(DEV).outcome, 'offline');
});

test('probe: ошибка чтения — unknown, negative cache, затем перечитывание', async () => {
  let fail = true;
  const { probe, calls, advance } = makeProbe({
    fetchDevice: async () => {
      if (fail) throw new Error('iot down');
      return okDevice(false);
    },
  });
  probe.observe(DEV);
  await drainBackground();
  assert.equal(probe.get(DEV), null);
  assert.equal(probe.peek(DEV).outcome, 'error');
  probe.observe(DEV); // недавняя неудача — не перечитываем
  await drainBackground();
  assert.equal(calls.length, 1);
  advance(5_001); // negTtl прошёл
  fail = false;
  probe.observe(DEV);
  await drainBackground();
  assert.equal(calls.length, 2);
  assert.deepEqual(probe.get(DEV), { on: false, at: T0 + 5_001 });
});

test('probe: нет on_off capability — unknown (no_capability)', async () => {
  const { probe } = makeProbe({ fetchDevice: async () => ({ ...okDevice(true), capabilities: [] }) });
  probe.observe(DEV);
  await drainBackground();
  assert.equal(probe.get(DEV), null);
  assert.equal(probe.peek(DEV).outcome, 'no_capability');
});

test('probe: сомнительные метаданные — unknown (dubious)', async () => {
  const future = Math.floor(T0 / 1000) + 3600; // last_updated из будущего
  const p1 = makeProbe({ fetchDevice: async () => okDevice(true, future) });
  p1.probe.observe(DEV);
  await drainBackground();
  assert.equal(p1.probe.get(DEV), null);
  assert.equal(p1.probe.peek(DEV).outcome, 'dubious');

  const p2 = makeProbe({
    fetchDevice: async () => ({
      ...okDevice(true),
      capabilities: [{ type: 'devices.capabilities.on_off', state: { instance: 'on', value: 'yes' } }],
    }),
  });
  p2.probe.observe(DEV);
  await drainBackground();
  assert.equal(p2.probe.get(DEV), null);
  assert.equal(p2.probe.peek(DEV).outcome, 'dubious');
});

test('probe: TTL — протухшее наблюдение не возвращается и перечитывается', async () => {
  const { probe, calls, advance } = makeProbe();
  probe.observe(DEV);
  await drainBackground();
  assert.deepEqual(probe.get(DEV), { on: true, at: T0 });
  probe.observe(DEV); // свежо — без сети
  await drainBackground();
  assert.equal(calls.length, 1);
  advance(30_001); // ttl прошёл
  assert.equal(probe.get(DEV), null, 'протухшее — unknown');
  probe.observe(DEV);
  await drainBackground();
  assert.equal(calls.length, 2);
});

test('probe: single-flight — параллельные observe схлопываются в один GET', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { probe, calls } = makeProbe({ fetchDevice: async () => (await gate, okDevice(true)) });
  probe.observe(DEV);
  probe.observe(DEV);
  probe.observe(DEV);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  release();
  await drainBackground();
  assert.deepEqual(probe.get(DEV), { on: true, at: T0 });
});

test('probe: min-interval throttle между GET', async () => {
  const { probe, calls, advance } = makeProbe({ cfg: { ttlMs: 1, negTtlMs: 0, minIntervalMs: 60_000 } });
  probe.observe(DEV);
  await drainBackground();
  assert.equal(calls.length, 1);
  advance(10); // кэш протух (ttl 1мс), но throttle ещё держит
  probe.observe(DEV);
  await drainBackground();
  assert.equal(calls.length, 1);
  advance(60_000);
  probe.observe(DEV);
  await drainBackground();
  assert.equal(calls.length, 2);
});

test('probe: мутаций нет — никакого скрытого HTTP помимо инжектированного GET', async () => {
  let fetchCalls = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error('unexpected http');
  };
  try {
    const { probe } = makeProbe();
    probe.observe(DEV);
    await drainBackground();
    assert.equal(fetchCalls, 0, 'probe сам не ходит в сеть: только fetchDevice (GET в проде)');
    assert.equal(probe.peek(DEV).outcome, 'ok');
  } finally {
    globalThis.fetch = savedFetch;
  }
});

// ---------- wiring: service → probe ----------

const catalog = {
  rooms: ['Кухня', 'Гостиная'],
  devices: [
    { id: 'light-kitchen', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true },
    { id: 'light-living', name: 'Свет', aliases: ['свет'], room: 'Гостиная', canPower: true },
  ],
};

const station = (device, room, mode) => ({
  id: 1000 + Math.abs([...device].reduce((a, c) => a + c.charCodeAt(0), 0)),
  device,
  key_hash: null,
  agent_id: null,
  name: null,
  room,
  alfred_mode: mode,
  created_at: 0,
  updated_at: 0,
});

const pred = (action, slots = [], confidence = 0.97) => [{ action, slots, confidence }];
const dev = (value) => ({ entity: 'device', value, confidence: 0.98 });
const roomSlot = (value) => ({ entity: 'room', value, confidence: 0.98 });

const svcDeps = (over = {}) => ({
  predict: async () => pred('turn_on', [dev('свет')]),
  catalog,
  state: () => null,
  now: () => T0,
  ...over,
});

function serviceProbe(over = {}) {
  const calls = [];
  const probe = new AlfredStateProbe({
    fetchDevice: over.fetchDevice ?? (async (id) => ({ ...okDevice(true), id })),
    now: () => T0,
    auditFn: over.auditFn, // undefined → продовый audit() в тестовую БД
    cfg: { enabled: true, deviceId: over.allow ?? 'light-kitchen', timeoutMs: 500, ttlMs: 30_000, negTtlMs: 5_000, minIntervalMs: 1_000 },
  });
  const orig = probe.observe.bind(probe);
  probe.observe = (id) => {
    calls.push(id);
    orig(id);
  };
  return { probe, calls };
}

test('shadow: решение триггерит наблюдение resolved id, ответ и audit обезличены', async () => {
  const { probe, calls } = serviceProbe();
  _setStateProbeForTests(probe);
  try {
    const st = station('probe-shadow', 'Кухня', 'shadow');
    const r = await alfredHandle({ station: st, text: 'включи свет' }, svcDeps());
    assert.equal(r.handled, false, 'shadow не меняет ответ');
    await drainBackground();
    assert.deepEqual(calls, ['light-kitchen'], 'наблюдаем ровно resolved id, без fan-out');
    const row = lastProbeAudit();
    assert.ok(row, 'audit alfred.state_probe');
    const meta = JSON.parse(row.meta);
    assert.equal(meta.dev, createHash('sha256').update('light-kitchen').digest('hex').slice(0, 12));
    assert.equal(meta.outcome, 'ok');
    assert.ok(!('text' in meta) && meta.dev !== 'light-kitchen', 'обезличенно');
  } finally {
    _setStateProbeForTests(null);
  }
});

test('dry_run: голос не ждёт медленный probe (fire-and-forget)', async () => {
  let resolved = false;
  const { probe, calls } = serviceProbe({
    fetchDevice: async (id) => {
      await new Promise((r) => setTimeout(r, 400));
      resolved = true;
      return { ...okDevice(true), id };
    },
  });
  _setStateProbeForTests(probe);
  try {
    const st = station('probe-dry', 'Кухня', 'dry_run');
    const t0 = Date.now();
    const r = await alfredHandle({ station: st, text: 'включи свет' }, svcDeps());
    const elapsed = Date.now() - t0;
    assert.equal(r.handled, true);
    assert.match(r.text, /не отправлена/);
    assert.ok(elapsed < 300, `ответ не ждал probe (${elapsed}ms)`);
    assert.equal(resolved, false, 'fetch ещё идёт — ответ уже ушёл');
    await drainBackground();
    assert.deepEqual(calls, ['light-kitchen']);
    assert.equal(resolved, true);
  } finally {
    _setStateProbeForTests(null);
  }
});

test('off: probe не вызывается вовсе', async () => {
  const { probe, calls } = serviceProbe();
  _setStateProbeForTests(probe);
  try {
    const st = station('probe-off', 'Кухня', 'off');
    const r = await alfredHandle({ station: st, text: 'включи свет' }, svcDeps());
    assert.equal(r.handled, false);
    await drainBackground();
    assert.equal(calls.length, 0);
  } finally {
    _setStateProbeForTests(null);
  }
});

test('dry_run: уточнение не наблюдается (нет цели), выбор кандидата — наблюдается', async () => {
  const { probe, calls } = serviceProbe({ allow: 'light-living' });
  _setStateProbeForTests(probe);
  try {
    const st = station('probe-clarify', null, 'dry_run');
    const r1 = await alfredHandle({ station: st, text: 'включи свет' }, svcDeps());
    assert.match(r1.text, /Где включить свет/);
    await drainBackground();
    assert.equal(calls.length, 0, 'неоднозначность — без сети, fan-out нет');
    const r2 = await alfredHandle({ station: st, text: 'в гостиной' }, svcDeps());
    assert.equal(r2.decision.deviceId, 'light-living');
    await drainBackground();
    assert.deepEqual(calls, ['light-living']);
  } finally {
    _setStateProbeForTests(null);
  }
});

// ---------- сценарии пилота .207 (владелец): одна лампа на Кухне ----------

test('shadow: «включи свет на кухне» со станции в другой комнате — наблюдается кухонная лампа', async () => {
  const { probe, calls } = serviceProbe();
  _setStateProbeForTests(probe);
  try {
    // Колонки на кухне нет и не предполагается: станция привязана к Гостиной,
    // комната приходит явно из команды и приоритетнее привязки.
    const st = station('probe-explicit-room', 'Гостиная', 'shadow');
    const r = await alfredHandle(
      { station: st, text: 'включи свет на кухне' },
      svcDeps({ predict: async () => pred('turn_on', [dev('свет'), roomSlot('кухне')]) }),
    );
    assert.equal(r.handled, false);
    await drainBackground();
    assert.deepEqual(calls, ['light-kitchen'], 'явная комната приоритетнее привязки станции');
  } finally {
    _setStateProbeForTests(null);
  }
});

test('dry_run: «включи свет» со станции room=Кухня — наблюдается кухонная лампа', async () => {
  const { probe, calls } = serviceProbe();
  _setStateProbeForTests(probe);
  try {
    const st = station('probe-station-room', 'Кухня', 'dry_run');
    const r = await alfredHandle({ station: st, text: 'включи свет' }, svcDeps());
    assert.equal(r.handled, true);
    assert.equal(r.decision.deviceId, 'light-kitchen');
    await drainBackground();
    assert.deepEqual(calls, ['light-kitchen']);
  } finally {
    _setStateProbeForTests(null);
  }
});

test('dry_run: две кухонные лампы — уточнение, первую не выбираем и наугад не читаем', async () => {
  const twoKitchen = {
    rooms: ['Кухня', 'Гостиная'],
    devices: [
      { id: 'light-kitchen-1', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true },
      { id: 'light-kitchen-2', name: 'Люстра', aliases: ['свет'], room: 'Кухня', canPower: true },
    ],
  };
  const { probe, calls } = serviceProbe({ allow: 'light-kitchen-1' });
  _setStateProbeForTests(probe);
  try {
    const st = station('probe-ambiguous', 'Гостиная', 'dry_run');
    const r = await alfredHandle(
      { station: st, text: 'включи свет на кухне' },
      svcDeps({ catalog: twoKitchen, predict: async () => pred('turn_on', [dev('свет'), roomSlot('кухне')]) }),
    );
    assert.equal(r.decision.kind, 'clarify');
    await drainBackground();
    assert.equal(calls.length, 0, 'неоднозначность — без чтения состояния; ID подтверждается до пилота');
  } finally {
    _setStateProbeForTests(null);
  }
});

test('dry_run: единственная цель — группа → planned, но probe молчит', async () => {
  const groupCatalog = {
    rooms: ['Кухня'],
    devices: [{ id: 'group:kitchen-lights', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true }],
  };
  const { probe, calls } = serviceProbe({ allow: 'group:kitchen-lights' });
  _setStateProbeForTests(probe);
  try {
    const st = station('probe-group', 'Кухня', 'dry_run');
    const r = await alfredHandle({ station: st, text: 'включи свет' }, svcDeps({ catalog: groupCatalog }));
    assert.equal(r.decision.kind, 'answer');
    assert.equal(r.decision.deviceId, 'group:kitchen-lights');
    await drainBackground();
    assert.equal(calls.length, 0, 'группы не читаем даже при совпадении allowlist');
  } finally {
    _setStateProbeForTests(null);
  }
});
