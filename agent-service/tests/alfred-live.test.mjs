import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { alfredHandle, _setAlfredDepsForTests } from '../dist/alfred/service.js';
import { AlfredLiveExecutor, _setLiveExecutorForTests, LIVE_TEXT } from '../dist/alfred/live.js';
import { voiceSystemPrompt } from '../dist/loop/voice.js';
import { drainBackground } from '../dist/background.js';
import { db } from '../dist/db.js';
import { hashStationKey } from '../dist/auth.js';

/**
 * Alfred live: ограниченное реальное выполнение fast path.
 * Allowlist станции+устройства, только turn_on/turn_off одиночного света,
 * POST → readback, повторная мутация не шлётся, unknown/stale — не
 * подтверждение, ответы — фиксированные короткие строки без LLM.
 * Всё вне рамок — прежний раннер (handled=false).
 */

const NOW = 1_700_000_000_000;

const catalog = {
  rooms: ['Кухня', 'Гостиная', 'Спальня'],
  devices: [
    { id: 'light-kitchen', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true },
    { id: 'light-living', name: 'Свет', aliases: ['свет'], room: 'Гостиная', canPower: true },
    { id: 'tv-living', name: 'Телевизор', aliases: ['телевизор'], room: 'Гостиная', canPower: true },
  ],
};

const station = (device, room = null, mode = 'live') => ({
  id: 2000 + Math.abs([...device].reduce((a, c) => a + c.charCodeAt(0), 0)),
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
const dev = (value, confidence = 0.98) => ({ entity: 'device', value, confidence });
const roomSlot = (value) => ({ entity: 'room', value, confidence: 0.98 });

/** Исполнитель с spy-зависимостями и управляемым временем. */
const {withMockHa} = await import('./alfred-ha-fixture.mjs');

function makeLive(over = {}) {
  const calls = { action: [], readback: 0 };
  const audits = [];
  const state = { t: NOW, lastOnOff: null };
  const live = new AlfredLiveExecutor(withMockHa({
    cfg: {
      stations: ['svc-live'],
      devices: ['light-kitchen'],
      actionTimeoutMs: 100,
      readbackTimeoutMs: 100,
      pendingTtlMs: 10_000,
      stateTtlMs: 300_000,
      ...over.cfg,
    },
    now: () => state.t,
    action: over.action ?? (async (id, onOff) => {
      calls.action.push([id, onOff]);
      state.lastOnOff = onOff;
      return { accepted: true, unreachable: false };
    }),
    readback: over.readback ?? (async () => {
      calls.readback++;
      return { on: state.lastOnOff === 'on', offline: false, at: state.t };
    }),
    auditFn: (event, meta) => audits.push({ event, meta }),
  }));
  return { live, calls, audits, state };
}

const deps = (over = {}) => ({
  predict: async () => pred('turn_on', [dev('свет')]),
  catalog,
  state: () => null,
  now: () => NOW,
  ...over,
});

function setup(liveOver = {}, depsOver = {}) {
  const ctx = makeLive(liveOver);
  _setLiveExecutorForTests(ctx.live);
  _setAlfredDepsForTests(deps(depsOver));
  return ctx;
}

test.afterEach(() => {
  _setLiveExecutorForTests(null);
  _setAlfredDepsForTests(null);
});

// ---------- базовое выполнение ----------

test('live: turn_on allowlisted лампы — POST + readback, «Включаю»', async () => {
  const { calls, audits } = setup();
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'включи свет' });
  assert.equal(r.handled, true);
  assert.equal(r.mode, 'live');
  assert.equal(r.text, 'Включаю');
  assert.equal(r.decision.outcome, 'executed');
  assert.deepEqual(calls.action, [['light-kitchen', 'on']]);
  assert.equal(calls.readback, 1);
  const liveAudit = audits.find((a) => a.event === 'alfred.live');
  assert.equal(liveAudit.meta.outcome, 'executed');
  assert.equal(liveAudit.meta.action, 'turn_on');
  assert.equal(liveAudit.meta.dev, createHash('sha256').update('light-kitchen').digest('hex').slice(0, 12));
  assert.equal(liveAudit.meta.deviceId, undefined);
  assert.equal(JSON.stringify(liveAudit.meta).includes('light-kitchen'), false);
});

test('live: turn_off — «Выключила»', async () => {
  const { calls } = setup({}, { predict: async () => pred('turn_off', [dev('свет')]) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'выключи свет' });
  assert.equal(r.text, 'Выключила');
  assert.deepEqual(calls.action, [['light-kitchen', 'off']]);
});

test('live: уже включено по свежему state — «Уже горит», POST не шлём', async () => {
  const { calls } = setup({}, { state: (id) => (id === 'light-kitchen' ? { on: true, at: NOW - 1000 } : null) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'включи свет' });
  assert.equal(r.text, 'Уже горит');
  assert.equal(r.decision.outcome, 'no_op');
  assert.equal(calls.action.length, 0);
});

test('live: уже выключено — «Уже выключена», POST не шлём', async () => {
  const { calls } = setup(
    {},
    { predict: async () => pred('turn_off', [dev('свет')]), state: (id) => (id === 'light-kitchen' ? { on: false, at: NOW - 1000 } : null) },
  );
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'выключи свет' });
  assert.equal(r.text, 'Уже выключена');
  assert.equal(calls.action.length, 0);
});

test('live: stale state — НЕ подтверждение, команда выполняется', async () => {
  // Состоянию 10 минут (TTL 5 мин): «уже включено» из него не выдумываем.
  const { calls } = setup({}, { state: (id) => (id === 'light-kitchen' ? { on: true, at: NOW - 10 * 60_000 } : null) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'включи свет' });
  assert.equal(r.text, 'Включаю');
  assert.equal(calls.action.length, 1);
});

test('live: unknown state — не подтверждение, команда выполняется', async () => {
  const { calls } = setup({}, { state: () => null });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'включи свет' });
  assert.equal(r.text, 'Включаю');
  assert.equal(calls.action.length, 1);
});

// ---------- неподтверждённость и недоступность ----------

test('live: таймаут устройства на readback — «Не уверена, что включилась», без повтора POST', async () => {
  const { calls } = setup({ readback: async () => { throw new Error('timeout'); } });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'включи свет' });
  assert.equal(r.text, 'Команду отправила, но результат не подтверждён.');
  assert.equal(r.decision.outcome, 'unconfirmed');
  assert.equal(calls.action.length, 1);
});

test('live: readback не видит изменения — честный «Не уверена», подтверждение не выдумываем', async () => {
  const { calls } = setup({ readback: async () => ({ on: false, offline: false, at: NOW }) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'включи свет' });
  assert.equal(r.text, 'Команду отправила, но результат не подтверждён.');
  assert.equal(r.decision.outcome, 'unconfirmed');
  assert.equal(calls.action.length, 1);
});

test('live: устройство offline — «Лампа не отвечает»', async () => {
  const { calls } = setup({ readback: async () => ({ on: null, offline: true, at: NOW }) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'включи свет' });
  assert.equal(r.text, 'Устройство не отвечает.');
  assert.equal(r.decision.outcome, 'unavailable');
  assert.equal(calls.action.length, 1);
});

test('live: возврат в off после подтверждённого on — «Выключила»', async () => {
  const { calls } = setup();
  const st = station('svc-live', 'Кухня');
  const r1 = await alfredHandle({ station: st, text: 'включи свет' });
  assert.equal(r1.text, 'Включаю');
  _setAlfredDepsForTests(deps({ predict: async () => pred('turn_off', [dev('свет')]) }));
  const r2 = await alfredHandle({ station: st, text: 'выключи свет' });
  assert.equal(r2.text, 'Выключила');
  assert.deepEqual(calls.action, [['light-kitchen', 'on'], ['light-kitchen', 'off']]);
});

// ---------- guard-ветки: мутации нет, всё — прежнему раннеру ----------

// Отрицание («не выключай свет») здесь больше не passthrough: live отвечает
// фиксированным «Не выключаю» — см. alfred-live-context.test.mjs.
const guardCases = [
  ['question', 'включи свет?', pred('turn_on', [dev('свет')])],
  ['condition', 'включи свет если темно', pred('turn_on', [dev('свет')])],
  ['multi_action', 'включи свет и выключи свет', [pred('turn_on', [dev('свет')])[0], pred('turn_off', [dev('свет')])[0]]],
  ['multi_device', 'включи свет и телевизор', pred('turn_on', [dev('свет'), dev('телевизор')])],
  ['low_confidence', 'включи свет', pred('turn_on', [dev('свет')], 0.5)],
  ['low_slot_confidence', 'включи свет', pred('turn_on', [dev('свет', 0.3)])],
  ['action:set_value', 'сделай свет на 50', pred('set_value', [dev('свет'), { entity: 'value', value: '50', confidence: 0.9 }])],
];

for (const [reason, text, predictions] of guardCases) {
  test(`live guard: ${reason} — passthrough в раннер, POST не шлём`, async () => {
    const { calls } = setup({}, { predict: async () => predictions });
    const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text });
    assert.equal(r.handled, false);
    assert.equal(r.reason, reason);
    assert.equal(calls.action.length, 0);
  });
}

test('live guard: устройство вне allowlist — прежний раннер, POST не шлём', async () => {
  const { calls } = setup();
  const r = await alfredHandle({ station: station('svc-live', 'Гостиная'), text: 'включи свет' });
  assert.equal(r.handled, false);
  assert.equal(r.reason, 'live_device_not_allowed');
  assert.equal(calls.action.length, 0);
});

test('live guard: цель-группа — прежний раннер, POST не шлём', async () => {
  const groupCatalog = {
    rooms: ['Кухня'],
    devices: [{ id: 'group:g1', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true }],
  };
  const { calls } = setup({}, { catalog: groupCatalog });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'включи свет' });
  assert.equal(r.handled, false);
  assert.equal(r.reason, 'live_device_not_allowed');
  assert.equal(calls.action.length, 0);
});

test('live guard: станция вне allowlist — режим эквивалентен dry_run (fail-closed)', async () => {
  const { calls } = setup();
  const r = await alfredHandle({ station: station('svc-other', 'Кухня'), text: 'включи свет' });
  assert.equal(r.handled, true);
  assert.match(r.text, /не отправлена/);
  assert.equal(calls.action.length, 0);
});

test('live guard: mode off — быстрый путь выключен, POST не шлём', async () => {
  const { calls } = setup();
  const r = await alfredHandle({ station: station('svc-live', 'Кухня', 'off'), text: 'включи свет' });
  assert.equal(r.handled, false);
  assert.equal(calls.action.length, 0);
});

// ---------- нет цели ----------

test('live: цели нет в комнате станции — «Такой лампы нет», POST не шлём', async () => {
  const { calls } = setup();
  const r = await alfredHandle({ station: station('svc-live', 'Спальня'), text: 'включи свет' });
  assert.equal(r.handled, true);
  assert.equal(r.text, 'Такой лампы нет');
  assert.equal(calls.action.length, 0);
});

test('live: явная комната вне каталога — «Такой лампы нет», POST не шлём', async () => {
  const { calls } = setup({}, { predict: async () => pred('turn_on', [dev('свет'), roomSlot('гараже')]) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'включи свет в гараже' });
  assert.equal(r.handled, true);
  assert.equal(r.text, 'Такой лампы нет');
  assert.equal(calls.action.length, 0);
});

// ---------- уточнение ----------

test('live: неоднозначность — «В какой комнате?», выбор исполняется', async () => {
  const { calls } = setup();
  const st = station('svc-live', null);
  const r1 = await alfredHandle({ station: st, text: 'включи свет' });
  assert.equal(r1.text, 'В какой комнате?');
  assert.equal(calls.action.length, 0);
  const r2 = await alfredHandle({ station: st, text: 'на кухне' });
  assert.equal(r2.text, 'Включаю');
  assert.deepEqual(calls.action, [['light-kitchen', 'on']]);
});

test('live: ответ мимо кандидатов — короткий переспрос, ожидание сохраняется', async () => {
  const { calls } = setup();
  const st = station('svc-live', null);
  await alfredHandle({ station: st, text: 'включи свет' });
  const r1 = await alfredHandle({ station: st, text: 'на балконе' });
  assert.equal(r1.text, 'В какой комнате?');
  const r2 = await alfredHandle({ station: st, text: 'на кухне' });
  assert.equal(r2.text, 'Включаю');
  assert.equal(calls.action.length, 1);
});

// ---------- фиксированные строки и промпт раннера ----------

test('live: фиксированные строки — точные, короткие, без markdown/эмодзи', () => {
  assert.equal(LIVE_TEXT.turnedOn, 'Включаю');
  assert.equal(LIVE_TEXT.turnedOff, 'Выключила');
  assert.equal(LIVE_TEXT.alreadyOn, 'Уже горит');
  assert.equal(LIVE_TEXT.alreadyOff, 'Уже выключена');
  assert.equal(LIVE_TEXT.unconfirmedOn, 'Команду отправила, но результат не подтверждён.');
  assert.equal(LIVE_TEXT.unconfirmedOff, 'Команду отправила, но результат не подтверждён.');
  assert.equal(LIVE_TEXT.unavailable, 'Лампа не отвечает');
  assert.equal(LIVE_TEXT.clarify, 'В какой комнате?');
  assert.equal(LIVE_TEXT.noTarget, 'Такой лампы нет');
  assert.equal(LIVE_TEXT.negatedOn, 'Не включаю');
  assert.equal(LIVE_TEXT.negatedOff, 'Не выключаю');
  for (const s of Object.values(LIVE_TEXT)) {
    assert.ok(s.length <= 60, `строка длиннее 60: ${s}`);
    assert.ok(!/[*_`#~[\]()\\|]/.test(s), `markdown в строке: ${s}`);
    assert.ok(!/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u.test(s), `эмодзи в строке: ${s}`);
    assert.ok(!/\s{2,}/.test(s), `двойной пробел: ${s}`);
  }
});

test('voice prompt: лимит голосового ответа в системном промпте раннера', () => {
  const p = voiceSystemPrompt('Ты помощник.');
  assert.match(p, /1–3 слова/);
  assert.match(p, /60 символов/);
  assert.match(p, /100 символов/);
  assert.match(p, /канцелярит/);
  assert.match(p, /без markdown/);
});

// ---------- HTTP-уровень ----------

async function withApp(fn) {
  const express = (await import('express')).default;
  const { dataRouter } = await import('../dist/routes/data.js');
  const app = express();
  app.use(express.json());
  app.use(dataRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    await fn(server.address().port);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function insertStation(device, room, mode) {
  const key = `sk-station-${device}-testkey1234567890`;
  db.prepare(
    'insert into stations(device,key_hash,room,alfred_mode,agent_id,created_at,updated_at) values(?,?,?,?,?,0,0)',
  ).run(device, hashStationKey(key), room, mode, agentId());
  return key;
}

function agentId() {
  const existing = db.prepare("select id from agents where slug='home'").get();
  if (existing) return existing.id;
  db.prepare("insert into agents(slug,system_prompt,model,tools_enabled,created_at,updated_at) values('home','','mock','[]',0,0)").run();
  return db.prepare("select id from agents where slug='home'").get().id;
}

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

test('route: live отвечает «Включаю» до раннера (LLM не вызывается), один POST', async () => {
  const key = insertStation('route-live', 'Кухня', 'live');
  const ctx = makeLive({ cfg: { stations: ['route-live'] } });
  _setLiveExecutorForTests(ctx.live);
  _setAlfredDepsForTests(deps());
  let llmCalls = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => (llmCalls++, sse('ответ модели'));
  try {
    await withApp(async (port) => {
      const r = await postChat(port, key, 'включи свет');
      assert.equal(r.status, 200);
      assert.equal(r.body.choices[0].message.content, 'Включаю');
      assert.equal(r.body.agent_meta.alfred.mode, 'live');
      assert.equal(r.body.agent_meta.alfred.outcome, 'executed');
      assert.equal(llmCalls, 0);
      assert.equal(ctx.calls.action.length, 1);
      // Повтор — «Уже горит», второго POST нет.
      const r2 = await postChat(port, key, 'включи свет');
      assert.equal(r2.body.choices[0].message.content, 'Уже горит');
      assert.equal(ctx.calls.action.length, 1);
    });
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('route: live passthrough (непонятная фраза) уходит прежнему раннеру', async () => {
  const key = insertStation('route-live2', 'Кухня', 'live');
  const ctx = makeLive({ cfg: { stations: ['route-live2'] } });
  _setLiveExecutorForTests(ctx.live);
  _setAlfredDepsForTests(deps({ predict: async () => pred('out_of_scope', [], 0.9) }));
  let llmCalls = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => (llmCalls++, Response.json({ choices: [{ message: { content: 'ответ модели' } }] }));
  try {
    await withApp(async (port) => {
      const r = await postChat(port, key, 'расскажи анекдот');
      assert.equal(r.body.choices[0].message.content, 'ответ модели');
      assert.equal(llmCalls, 1);
      assert.equal(ctx.calls.action.length, 0);
    });
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('route: станция с live вне allowlist — dry_run fail-closed, POST не шлём', async () => {
  const key = insertStation('route-live3', 'Кухня', 'live');
  const ctx = makeLive(); // allowlist только svc-live
  _setLiveExecutorForTests(ctx.live);
  _setAlfredDepsForTests(deps());
  let llmCalls = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => (llmCalls++, sse('ответ модели'));
  try {
    await withApp(async (port) => {
      const r = await postChat(port, key, 'включи свет');
      assert.match(r.body.choices[0].message.content, /не отправлена/);
      assert.equal(llmCalls, 0);
      assert.equal(ctx.calls.action.length, 0);
    });
  } finally {
    globalThis.fetch = savedFetch;
  }
});

await drainBackground();
