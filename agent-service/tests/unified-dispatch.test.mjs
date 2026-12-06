// Единый вход хода (HOME_DISPATCH=1): дом по комнате станции, явная музыка,
// отказ опасной нагрузки и честный отказ без тихого legacy, когда мозг молчит.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.HOME_DISPATCH = '1';
process.env.HOME_PROVIDER = 'ha';
process.env.OPENCLAW_ENABLED = '1';
process.env.OPENCLAW_BASE_URL = 'http://127.0.0.1:4293';
process.env.OPENCLAW_GATEWAY_TOKEN = 'openclaw-test-token-not-secret';
process.env.OPENCLAW_SHARED_AGENT = 'brain';
process.env.OPENCLAW_SHARED_STATIONS = '192.168.88.48-5555';

const { db } = await import('../dist/db.js');
const { hashStationKey } = await import('../dist/auth.js');
const { _setYandexServiceDepsForTests } = await import('../dist/lanes/yandex-service.js');
const { getHaHomeProvider } = await import('../dist/home/ha.js');
const { guardHome } = await import('../dist/home/guard.js');
const { dispatchHome } = await import('../dist/home/dispatch.js');

db.prepare(
  "insert into agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock','[]',3,12000,250,1,0,0)",
).run();
const agentId = db.prepare("select id from agents where slug='home'").get().id;

function station(device, room, brain) {
  const key = `sk-station-${device}-testkey1234567890`;
  db.prepare(
    'insert or ignore into stations(device,key_hash,room,brain,agent_id,created_at,updated_at) values(?,?,?,?,?,0,0)',
  ).run(device, hashStationKey(key), room, brain, agentId);
  return key;
}
const office = station('192.168.88.48-5555', 'Кабинет', 'openclaw');
const kids = station('kids-u', 'Детская', 'openclaw');
const legacy = station('pano-u', 'Коридор', 'legacy');

const catalog = {
  areas: [{ area_id: 'office', name: 'Кабинет' }, { area_id: 'kids', name: 'Детская' }],
  devices: [
    { id: 'd1', name: 'Торшер', area_id: 'office' },
    { id: 'd2', name: 'Ночник', area_id: 'kids' },
    { id: 'd3', name: 'Розетка котла', area_id: 'office' },
  ],
  entities: [
    { entity_id: 'light.torsher', device_id: 'd1', name: 'Торшер' },
    { entity_id: 'light.nochnik', device_id: 'd2', name: 'Ночник' },
    { entity_id: 'switch.boiler', device_id: 'd3', name: 'Розетка котла' },
    { entity_id: 'cover.window', area_id: 'office', name: 'Штора' },
    { entity_id: 'sensor.temp', area_id: 'office', name: 'Термометр' },
  ],
};
const states = [
  { entity_id: 'light.torsher', state: 'off' },
  { entity_id: 'light.nochnik', state: 'off' },
  { entity_id: 'switch.boiler', state: 'off' },
  { entity_id: 'cover.window', state: 'closed' },
  { entity_id: 'sensor.temp', state: '0', attributes: {device_class: 'temperature', unit_of_measurement: '°C'} },
];

const calls = [];
const ha = getHaHomeProvider();
ha.readCatalog = ha.readCatalogOnce = async () => catalog;
ha.catalogLease = async () => ({ catalog: await ha.readCatalogOnce(), current: () => true });
ha.readVoiceStates = async () => states;
ha.call = async (entity, service, _data, opId) => {
  calls.push({ entity, service, opId });
  return { outcome: 'executed', reason: 'fresh_state_changed', operation_id: opId, ms: 1 };
};

let musicCalls = 0;
let ocCalls = 0;
let ocDown = false;
let lastGateway;
_setYandexServiceDepsForTests({
  resolveStationByIp: async () => ({ station: { name: 'Кабинет' }, token: 't', hasToken: true }),
  exchange: async () => {
    musicCalls += 1;
    return { sent: [{}], frames: [{ status: 'SUCCESS', state: { playing: true, volume: 0.4 } }], ms: 1 };
  },
});
const savedFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1:4293')) {
    ocCalls += 1;
    lastGateway = { headers: opts.headers, body: JSON.parse(opts.body) };
    if (ocDown) return new Response('down', { status: 503 });
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'Ответ мозга' } }] });
  }
  if (u.startsWith('http://mock.invalid')) throw new Error('legacy LLM вызван — тихий fallback');
  return savedFetch(url, opts);
};

async function withApp(fn) {
  const express = (await import('express')).default;
  const { dataRouter } = await import('../dist/routes/data.js');
  const app = express();
  app.use(express.json());
  app.use(dataRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try { await fn(server.address().port); } finally { await new Promise((r) => server.close(r)); }
}
function post(port, key, text, deliveryId) {
  return new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...(deliveryId ? { 'Idempotency-Key': deliveryId } : {}) },
    }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'agent:home', messages: [{ role: 'user', content: 'Старая реплика' }, { role: 'assistant', content: 'Старый ответ' }, { role: 'user', content: text }] }));
  });
}

test('HTTP redelivery returns the original write outcome after catalog and mode change', async () => {
  const before = calls.length;
  const entity = catalog.entities[0];
  const mode = db.prepare('UPDATE stations SET alfred_mode=? WHERE device=?');
  const device = '192.168.88.48-5555';
  try {
    await withApp(async port => {
      const first = await post(port, office, 'включи торшер', 'same-delivery');
      assert.equal(first.body.agent_meta.outcome, 'confirmed');
      catalog.entities[0] = { ...entity, name: 'Котёл' };
      mode.run('dry_run', device);
      const replay = await post(port, office, 'включи торшер', 'same-delivery');
      assert.deepEqual(replay.body.agent_meta, first.body.agent_meta);
      assert.equal(replay.body.choices[0].message.content, first.body.choices[0].message.content);
      assert.equal(calls.length, before + 1);
      assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE event='dispatch.turn' AND json_extract(meta,'$.operation_id')=?").get(first.body.agent_meta.operation_id).n, 1);
    });
  } finally { mode.run('off', device); catalog.entities[0] = entity; }
});

test('clarification stays fast and rechecks the chosen target against the fresh catalog', async () => {
  const extra = { entity_id: 'light.desk', area_id: 'office', name: 'Бра' };
  catalog.entities.push(extra);
  const before = calls.length;
  const gatewayBefore = ocCalls;
  try {
    await withApp(async port => {
      const ask = await post(port, office, 'включи свет');
      assert.equal(ask.body.agent_meta.outcome, 'clarification');
      assert.match(ask.body.choices[0].message.content, /Бра/);
      assert.equal(calls.length, before);
      const selection = await post(port, office, 'бра');
      assert.equal(selection.body.agent_meta.outcome, 'confirmed');
      assert.equal(calls.at(-1).entity, 'light.desk');
      await post(port, office, 'включи свет');
      extra.name = 'Котёл';
      const blocked = await post(port, office, 'бра');
      assert.equal(blocked.body.choices[0].message.content, 'Такого устройства не нашла.');
      assert.equal(calls.length, before + 1);
      assert.equal(ocCalls, gatewayBefore);
    });
  } finally { catalog.entities.pop(); }
});
const lastAudit = (event, device) => {
  const id = db.prepare('select id from stations where device=?').get(device).id;
  return JSON.parse(db.prepare('select meta from audit where event=? and station_id=? order by id desc limit 1').get(event, id).meta);
};

test('одна фраза с двух колонок включает свет своей комнаты', async () => {
  calls.length = 0;
  await withApp(async (port) => {
    const a = await post(port, office, 'включи свет');
    const b = await post(port, kids, 'включи свет');
    assert.equal(a.status, 200);
    assert.equal(a.body.choices[0].message.content, 'Включила.');
    assert.equal(b.body.choices[0].message.content, 'Включила.');
    assert.deepEqual(calls.map((c) => c.entity), ['light.torsher', 'light.nochnik']);
    const audit = lastAudit('dispatch.turn', '192.168.88.48-5555');
    assert.equal(audit.outcome, 'confirmed');
    assert.equal(audit.route, 'fast');
    assert.equal(audit.operation_id, calls[0].opId);
    assert.equal(Object.hasOwn(audit, 'text'), false);
    assert.equal(ocCalls, 0, 'дом не зовёт мозг');
  });
});

test('розетка котла — отказ без вызова и без мозга', async () => {
  const before = calls.length;
  await withApp(async (port) => {
    const r = await post(port, office, 'включи розетку котла');
    assert.equal(r.body.agent_meta.outcome, 'denied');
    assert.equal(calls.length, before);
    assert.equal(lastAudit('dispatch.turn', '192.168.88.48-5555').reason_code, 'safety_denied');
  });
});

test('presence and coordinates never reach brain; general uses only current user message', async () => {
  const before = ocCalls;
  await withApp(async port => {
    for (const q of ['Кто сейчас дома?', 'Где я сейчас?', 'Какие координаты устройства?', 'Присутствие в спальне?', 'Какой статус у camera.hall?']) {
      const r = await post(port, office, q);
      assert.equal(r.body.choices[0].message.content, 'Такого устройства не нашла.');
      assert.equal(lastAudit('dispatch.turn', '192.168.88.48-5555').route, 'fast');
    }
    assert.equal(ocCalls, before);
    for (const q of ['Почему небо голубое?', 'А вечером?']) {
      const r = await post(port, office, q);
      assert.equal(r.body.choices[0].message.content, 'Ответ мозга');
      assert.equal(lastAudit('dispatch.turn','192.168.88.48-5555').route,'brain');
      assert.deepEqual(lastGateway.body.messages, [{ role: 'user', content: q }]);
      assert.equal(lastGateway.headers['x-openclaw-session-key'], 'agent:brain:stations');
    }
  });
});

test('household readings and climate telemetry use fast; privacy and equipment controls stay blocked', async () => {
  const before = [calls.length, ocCalls];
  await withApp(async port => {
    for (const [q, text] of [['Горит ли торшер?', 'Свет не горит.'], ['Закрыта ли штора?', 'закрыто.'], ['Какая температура?', '0 градусов по Цельсию.']]) {
      const r = await post(port, office, q);
      assert.equal(r.body.choices[0].message.content, text);
      assert.equal(lastAudit('dispatch.turn','192.168.88.48-5555').route,'fast');
    }
    const snapshot = {
      areas: ['Кабинет', 'Спальня', 'Гостиная'].map((name, i) => ({ area_id: `room${i}`, name })),
      devices: [0, 1, 2].map(i => ({ id: `climate${i}`, area_id: `room${i}`, name: 'LUMI', name_by_user: 'Датчик климата' })),
      entities: [],
    };
    const samples = [], checks = [];
    const add = (entity_id, name, device_id, state, attributes) => {
      snapshot.entities.push({ entity_id, name, device_id });
      samples.push({ entity_id, state, attributes });
    };
    for (const [i, room] of ['кабинете', 'спальне', 'гостиной'].entries()) {
      for (const [kind, name, value, unit, answer] of [
        ['temperature', 'Температура', '21', '°C', '21 градус по Цельсию.'],
        ['humidity', 'Влажность', '45', '%', '45 %.'],
        ['pressure', 'Давление', '755', 'мм рт. ст', '755 мм рт. ст.'],
      ]) {
        const id = `sensor.thermostat_${i}_${kind}`;
        add(id, `${name} котла`, `climate${i}`, value, { device_class: kind, friendly_name: `Датчик климата ${name}`, unit_of_measurement: unit });
        checks.push([`${kind === 'pressure' ? 'Какое' : 'Какая'} ${name.toLowerCase()} в ${room}?`, id, answer]);
      }
    }
    add('sensor.battery', 'Батарейка', 'climate0', '89', { device_class: 'battery', unit_of_measurement: '%' });
    add('sensor.signal', 'Уровень сигнала', 'climate0', '120', { friendly_name: 'Датчик климата Уровень сигнала', unit_of_measurement: 'lqi' });
    checks.push(['Статус батарейка', 'sensor.battery', '89 %.'], ['Показания уровень сигнала', 'sensor.signal', '120 lqi.']);
    snapshot.devices.push({ id: 'car', name_by_user: 'Машина' }, { id: 'phone', model: 'iPhone 16' }, { id: 'router', manufacturer: 'MikroTik' });
    for (const [i, parent] of ['car', 'phone', 'router', 'climate0', 'climate0', 'climate0'].entries()) {
      const id = `sensor.${['probe_a', 'probe_b', 'probe_c', 'presence_flag', 'coordinates_flag', 'probe_f'][i]}`;
      add(id, `Точка ${i}`, parent, '26', { device_class: 'temperature', ...(i === 5 ? { latitude: 0 } : {}) });
    }
    add('climate.heating', 'Блок Альфа', 'climate0', 'off');
    add('switch.heating', 'Выключатель Бета', 'climate0', 'off');
    add('light.gamma', 'Лампа Гамма', 'climate0', 'off');
    const saved = [ha.readCatalogOnce, ha.readVoiceStates];
    ha.readCatalogOnce = async () => snapshot;
    ha.readVoiceStates = async () => samples;
    try {
      for (const [q, entity, answer] of checks) {
        const r = await post(port, office, q);
        assert.equal(r.status, 200, q);
        assert.equal(r.body.choices[0].message.content, answer, q);
        const a = lastAudit('dispatch.turn', '192.168.88.48-5555');
        assert.deepEqual([a.route, a.outcome, a.entity_id], ['fast', 'answered', entity], q);
      }
      for (const q of [...Array.from({ length: 6 }, (_, i) => `Статус точка ${i}`),
        'Статус блок альфа', 'Статус выключатель бета', 'Включи блок альфа', 'Включи выключатель бета', 'Включи лампу гамма']) {
        await post(port, office, q);
        const a = lastAudit('dispatch.turn', '192.168.88.48-5555');
        assert.deepEqual([a.route, a.reason_code, a.entity_id, a.execution], ['fast', 'safety_denied', null, 'none'], q);
      }
      for (const id of ['climate.heating', 'switch.heating', 'light.gamma']) {
        assert.equal(guardHome(id, 'turn_on', undefined, { state: 'off' }, undefined, snapshot.devices[0]), 'safety_denied', id);
      }
    } finally { [ha.readCatalogOnce, ha.readVoiceStates] = saved; }
  });
  assert.deepEqual([calls.length, ocCalls], before);
});

test('states_rest: retries only the failed read once and audits safe codes', async () => {
  const [source, method, knownCode] = ['states_rest', 'readVoiceStates', 'ha_connect_failed'];
  const saved = ha[method];
  const device = '192.168.88.48-5555';
  const before = [calls.length, ocCalls];
  let attempts = 0;
  try {
    await withApp(async port => {
      ha[method] = async (...args) => {
        if (++attempts === 1) throw new Error(knownCode);
        return saved(...args);
      };
      const read = await post(port, office, 'Какая температура?');
      assert.equal(read.body.choices[0].message.content, '0 градусов по Цельсию.');
      let a = lastAudit('dispatch.turn', device);
      assert.deepEqual([a.route, a.outcome, attempts], ['fast', 'answered', 2]);
      const { ms, ...diagnostic } = a.ha_read.find(x => x.source === source);
      assert.ok(ms >= 0);
      assert.deepEqual(diagnostic, { source, code: 'ok', attempts: 2, failures: [knownCode] });
      assert.equal(a.ha_read.find(x => x.source !== source).attempts, 1);

      attempts = 0;
      ha[method] = async () => {
        if (++attempts === 1) throw new Error(knownCode);
        throw new Error('test-private-error-material');
      };
      const fail = await post(port, office, 'Какая температура?');
      assert.equal(fail.body.choices[0].message.content, 'Дом сейчас недоступен.');
      a = lastAudit('dispatch.turn', device);
      const bad = a.ha_read.find(x => x.source === source);
      assert.deepEqual([a.reason_code, bad.code, bad.attempts, attempts, bad.failures], ['ha_unavailable', 'ha_read_failed', 2, 2, [knownCode, 'ha_read_failed']]);
      assert.doesNotMatch(JSON.stringify(a), /test-private-error-material|Какая температура/);
    });
    assert.deepEqual([calls.length, ocCalls], before);
  } finally { ha[method] = saved; }
});

test('catalog loss is audited once with a safe code, without retry or forwarding to the brain', async () => {
  const saved = ha.catalogLease;
  const before = ocCalls;
  let attempts = 0;
  try {
    ha.catalogLease = async () => { attempts++; throw Error('ha_disconnected'); };
    await withApp(async port => {
      const r = await post(port, office, 'Какая температура?');
      assert.equal(r.body.choices[0].message.content, 'Дом сейчас недоступен.');
      const a = lastAudit('dispatch.turn', '192.168.88.48-5555');
      const { ms, ...diagnostic } = a.ha_read[0];
      assert.ok(ms >= 0);
      assert.deepEqual(diagnostic, { source: 'catalog_ws', code: 'ha_disconnected', attempts: 1, failures: ['ha_disconnected'] });
      assert.equal(a.entity_id, null);
      assert.doesNotMatch(JSON.stringify(a), /Какая температура/);
    });
    assert.deepEqual([attempts, ocCalls], [1,before]);
  } finally { ha.catalogLease = saved; }
});

test('a failed home write is never retried by the reader', async () => {
  const saved = ha.call;
  let writes = 0;
  ha.call = async () => { writes++; throw new Error('service failed'); };
  try {
    await withApp(async port => {
      const r = await post(port, office, 'Включи торшер');
      assert.equal(r.body.choices[0].message.content, 'Не смогла подтвердить результат.');
      const a = lastAudit('dispatch.turn', '192.168.88.48-5555');
      assert.deepEqual([a.reason_code, writes, ...a.ha_read.map(x => x.attempts)], ['ha_unavailable', 1, 1, 1]);
    });
  } finally { ha.call = saved; }
});

test('read budget and cancellation stop retries without surfacing raw errors', async () => {
  let time = 0;
  const controller = new AbortController();
  const deps = { now: () => time, readBudgetMs: 200, catalog: async () => ({ catalog, current: () => true }), call: () => assert.fail('unexpected write') };
  const expired = await dispatchHome('Какая температура?', 'Кабинет', { ...deps, states: async () => { time = 200; throw new Error('ha_timeout'); } });
  assert.equal(expired.reason, 'ha_unavailable');
  assert.deepEqual(expired.haRead.find(d => d.source === 'states_rest'), { source: 'states_rest', code: 'ha_budget', ms: 200, attempts: 1, failures: ['ha_timeout'] });
  time = 0;
  const canceled = await dispatchHome('Какая температура?', 'Кабинет', { ...deps, signal: controller.signal, states: async () => { controller.abort(); throw new Error('test-private-error-material'); } });
  assert.equal(canceled.reason, 'ha_unavailable');
  assert.deepEqual(canceled.haRead.find(d => d.source === 'states_rest'), { source: 'states_rest', code: 'ha_cancelled', ms: 0, attempts: 1, failures: [] });
});

test('музыка идёт явным сервисным интентом, свет не трогает', async () => {
  const before = calls.length;
  await withApp(async (port) => {
    const r = await post(port, office, 'включи музыку');
    assert.equal(r.status, 200);
    assert.equal(musicCalls, 1);
    assert.equal(calls.length, before, 'музыка не включает свет');
    assert.equal(lastAudit('dispatch.turn', '192.168.88.48-5555').route, 'yandex_service');
  });
});

test('молчащий мозг — честный отказ, legacy LLM не вызывается', async () => {
  ocDown = true;
  await withApp(async (port) => {
    const r = await post(port, legacy, 'какая погода');
    assert.equal(r.body.agent_meta.outcome, 'failed');
    assert.equal(lastAudit('dispatch.turn', 'pano-u').route, 'brain');
  });
});
