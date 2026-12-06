import test from 'node:test';
import assert from 'node:assert/strict';
import { alfredHandle, _setAlfredDepsForTests } from '../dist/alfred/service.js';
import { drainBackground } from '../dist/background.js';
import { db } from '../dist/db.js';
import { hashStationKey } from '../dist/auth.js';

const NOW = 1_700_000_000_000;

const catalog = {
  rooms: ['Кухня', 'Гостиная', 'Спальня'],
  devices: [
    { id: 'light-kitchen', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true },
    { id: 'light-living', name: 'Свет', aliases: ['свет'], room: 'Гостиная', canPower: true },
    { id: 'tv-living', name: 'Телевизор', aliases: ['телик'], room: 'Гостиная', canPower: true },
  ],
};

const station = (device, room = null, mode = 'dry_run') => ({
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

const deps = (over = {}) => ({
  predict: async () => pred('turn_on', [dev('свет')]),
  catalog,
  state: () => null,
  now: () => NOW,
  ...over,
});

const lastAudit = (event) =>
  db.prepare('select meta from audit where event = ? order by id desc limit 1').get(event);

test('off: быстрый путь выключен, решение не считается', async () => {
  let predicted = 0;
  const r = await alfredHandle(
    { station: station('svc-off', 'Кухня', 'off'), text: 'включи свет' },
    deps({ predict: async () => (predicted++, pred('turn_on', [dev('свет')])) }),
  );
  assert.equal(r.handled, false);
  assert.equal(predicted, 0);
});

test('shadow: ответ не меняется, решение пишется в audit фоном', async () => {
  const st = station('svc-shadow', 'Кухня', 'shadow');
  const r = await alfredHandle({ station: st, text: 'включи свет' }, deps());
  assert.equal(r.handled, false);
  await drainBackground();
  const row = lastAudit('alfred.shadow');
  assert.ok(row, 'audit alfred.shadow');
  const meta = JSON.parse(row.meta);
  assert.equal(meta.mode, 'shadow');
  assert.equal(meta.decision, 'answer');
  assert.equal(meta.outcome, 'planned');
});

test('dry_run: однозначная цель — ответ без раннера, команда не отправлена', async () => {
  const st = station('svc-dry', 'Кухня', 'dry_run');
  const r = await alfredHandle({ station: st, text: 'включи свет' }, deps());
  assert.equal(r.handled, true);
  assert.equal(r.mode, 'dry_run');
  assert.match(r.text, /Включить Свет в комнате «Кухня»/);
  assert.match(r.text, /не отправлена/);
  const meta = JSON.parse(lastAudit('alfred.decision').meta);
  assert.equal(meta.decision, 'answer');
  assert.equal(meta.outcome, 'planned');
});

test('dry_run: явная комната приоритетнее привязки станции', async () => {
  const st = station('svc-room', 'Кухня', 'dry_run');
  const r = await alfredHandle(
    { station: st, text: 'выключи свет в гостиной' },
    deps({ predict: async () => pred('turn_off', [dev('свет'), roomSlot('гостиной')]) }),
  );
  assert.equal(r.handled, true);
  assert.match(r.text, /Гостиная/);
  assert.equal(r.decision.deviceId, 'light-living');
});

test('dry_run: неоднозначность — уточнение, ответ по комнате в пределах TTL', async () => {
  const st = station('svc-clarify', null, 'dry_run');
  let t = NOW;
  const d = deps({ now: () => t });
  const r1 = await alfredHandle({ station: st, text: 'включи свет' }, d);
  assert.equal(r1.handled, true);
  assert.match(r1.text, /Где включить свет/);
  const r2 = await alfredHandle({ station: st, text: 'в гостиной' }, d);
  assert.equal(r2.handled, true);
  assert.equal(r2.decision.outcome, 'planned');
  assert.match(r2.text, /Гостиная/);
});

test('dry_run: просроченное уточнение не наследуется — новая команда', async () => {
  const st = station('svc-ttl', null, 'dry_run');
  let t = NOW;
  const d = deps({ now: () => t });
  const r1 = await alfredHandle({ station: st, text: 'включи свет' }, d);
  assert.match(r1.text, /Где включить свет/);
  t = NOW + 120_000; // TTL 90с истёк
  // Та же фраза-ответ теперь идёт обычным путём (модель видит out_of_scope).
  const r2 = await alfredHandle(
    { station: st, text: 'в гостиной' },
    deps({ now: () => t, predict: async () => pred('out_of_scope', [], 0.9) }),
  );
  assert.equal(r2.handled, false);
  const expired = db.prepare("select count(*) n from audit where event='alfred.clarify_expired'").get();
  assert.ok(expired.n >= 1);
});

test('dry_run: короткий ответ мимо кандидатов — переспрос, ожидание снято', async () => {
  const st = station('svc-miss', null, 'dry_run');
  const d = deps();
  await alfredHandle({ station: st, text: 'включи свет' }, d);
  const r = await alfredHandle({ station: st, text: 'на балконе' }, d);
  assert.equal(r.handled, true);
  assert.match(r.text, /Не поняла выбор/);
  // повторный ответ уже не ловится (pending consumed)
  const r2 = await alfredHandle(
    { station: st, text: 'на балконе' },
    deps({ predict: async () => pred('out_of_scope', [], 0.9) }),
  );
  assert.equal(r2.handled, false);
});

test('dry_run: новая команда отменяет ожидание уточнения', async () => {
  const st = station('svc-cancel', null, 'dry_run');
  const d = deps();
  await alfredHandle({ station: st, text: 'включи свет' }, d);
  const r = await alfredHandle(
    { station: st, text: 'включи телевизор' },
    deps({ predict: async () => pred('turn_on', [dev('телевизор')]) }),
  );
  assert.equal(r.handled, true);
  assert.match(r.text, /Телевизор/);
});

test('dry_run: no-op по свежему состоянию', async () => {
  const st = station('svc-noop', 'Кухня', 'dry_run');
  const r = await alfredHandle(
    { station: st, text: 'включи свет' },
    deps({ state: (id) => (id === 'light-kitchen' ? { on: true, at: NOW - 1000 } : null) }),
  );
  assert.equal(r.handled, true);
  assert.match(r.text, /уже включён/);
});

test('dry_run: passthrough при отрицании — handled=false', async () => {
  const st = station('svc-neg', 'Кухня', 'dry_run');
  const r = await alfredHandle(
    { station: st, text: 'не выключай свет' },
    deps({ predict: async () => pred('turn_off', [dev('свет')]) }),
  );
  assert.equal(r.handled, false);
  assert.equal(r.reason, 'negation');
});

test('dry_run: недоступный каталог — тихий passthrough, handled=false', async () => {
  const st = station('svc-nocat', 'Кухня', 'dry_run');
  const r = await alfredHandle({ station: st, text: 'включи свет' }, deps({ catalog: null }));
  assert.equal(r.handled, false);
  assert.equal(r.reason, 'catalog_unavailable');
  const meta = JSON.parse(lastAudit('alfred.decision').meta);
  assert.equal(meta.decision, 'passthrough');
  assert.equal(meta.reason, 'catalog_unavailable');
});

// ---------- HTTP-уровень: opt-in после auth станции, до раннера ----------

async function withApp(fn) {
  const express = (await import('express')).default;
  const { dataRouter } = await import('../dist/routes/data.js');
  const http = await import('node:http');
  const app = express();
  app.use(express.json());
  app.use(dataRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    await fn(server.address().port);
  } finally {
    await new Promise((r) => server.close(r));
    _setAlfredDepsForTests(null);
  }
}

function insertStation(device, room, mode) {
  const key = `sk-station-${device}-testkey1234567890`;
  db.prepare(
    'insert into stations(device,key_hash,room,alfred_mode,created_at,updated_at) values(?,?,?,?,0,0)',
  ).run(device, hashStationKey(key), room, mode);
  return key;
}

/** SSE-ответ, который ждёт chatStream раннера. */
const sse = (text) =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
    { headers: { 'Content-Type': 'text/event-stream' } },
  );

async function postChat(port, key, text) {
  const http = await import('node:http');
  return new Promise((resolve, reject) => {
    const req = http.request(
      `http://127.0.0.1:${port}/v1/chat/completions`,
      { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'agent:home', messages: [{ role: 'user', content: text }] }));
  });
}

test('route: dry_run отвечает до раннера (LLM не вызывается)', async () => {
  const key = insertStation('route-dry', 'Кухня', 'dry_run');
  // агент home нужен роутеру: привяжем станцию к существующему/новому агенту
  const agent = db.prepare("select * from agents where slug='home'").get();
  if (!agent) {
    db.prepare("insert into agents(slug,system_prompt,model,tools_enabled,created_at,updated_at) values('home','','mock','[]',0,0)").run();
  }
  const agentId = db.prepare("select id from agents where slug='home'").get().id;
  db.prepare('update stations set agent_id=? where device=?').run(agentId, 'route-dry');

  let llmCalls = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => (llmCalls++, Response.json({ choices: [{ message: { content: 'llm' } }] }));
  _setAlfredDepsForTests(deps());
  try {
    await withApp(async (port) => {
      const r = await postChat(port, key, 'включи свет');
      assert.equal(r.status, 200);
      const content = r.body.choices[0].message.content;
      assert.match(content, /Включить Свет в комнате «Кухня»/);
      assert.match(content, /не отправлена/);
      assert.equal(r.body.agent_meta.alfred.mode, 'dry_run');
      assert.equal(llmCalls, 0);
    });
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('route: off и shadow проходят в раннер; shadow пишет audit', async () => {
  const keyOff = insertStation('route-off', 'Кухня', 'off');
  const keyShadow = insertStation('route-shadow', 'Кухня', 'shadow');
  const agentId = db.prepare("select id from agents where slug='home'").get().id;
  db.prepare('update stations set agent_id=? where device in (?,?)').run(agentId, 'route-off', 'route-shadow');

  let llmCalls = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => (llmCalls++, Response.json({ choices: [{ message: { content: 'ответ модели' } }] }));
  _setAlfredDepsForTests(deps());
  try {
    await withApp(async (port) => {
      // Не-mutation текст: раннер отвечает моделью без маскировки NO_CONTROL.
      const r1 = await postChat(port, keyOff, 'какая сейчас погода');
      assert.equal(r1.body.choices[0].message.content, 'ответ модели');
      const r2 = await postChat(port, keyShadow, 'какая сейчас погода');
      assert.equal(r2.body.choices[0].message.content, 'ответ модели');
      assert.equal(llmCalls, 2);
      await drainBackground();
      assert.ok(lastAudit('alfred.shadow'));
    });
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('route: dry_run passthrough (отрицание) уходит в раннер', async () => {
  const key = insertStation('route-neg', 'Кухня', 'dry_run');
  const agentId = db.prepare("select id from agents where slug='home'").get().id;
  db.prepare('update stations set agent_id=? where device=?').run(agentId, 'route-neg');

  let llmCalls = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => (llmCalls++, sse('ответ модели'));
  _setAlfredDepsForTests(deps({ predict: async () => pred('turn_off', [dev('свет')]) }));
  try {
    await withApp(async (port) => {
      const r = await postChat(port, key, 'не выключай свет');
      // Отрицание прошло в раннер; fail-closed dry_run маскирует ответ честным
      // текстом режима проверки (нет control evidence, мутации запрещены).
      assert.match(r.body.choices[0].message.content, /Режим проверки: команды дому не отправляются/);
      assert.equal(llmCalls, 1);
    });
  } finally {
    globalThis.fetch = savedFetch;
  }
});
