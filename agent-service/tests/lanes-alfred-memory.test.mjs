import test from 'node:test';
import assert from 'node:assert/strict';

// Голый глагол («выключи») на lanes-станции: свежая память последней цели
// Альфреда отвечает вместо guard.bare_verb-уточнения (владелец, 27.11.2026:
// «включи мох» → «выключи» должно гасить мох, а не спрашивать «что именно»).
// Без свежей цели — прежнее поведение: короткий уточняющий вопрос.
process.env.LANES_CLASSIFIER_STATIONS = '192.168.88.48-5555';

const { db } = await import('../dist/db.js');
const { hashStationKey } = await import('../dist/auth.js');
const { _setAlfredDepsForTests } = await import('../dist/alfred/service.js');
const { AlfredLiveExecutor, _setLiveExecutorForTests } = await import('../dist/alfred/live.js');

db.prepare(
  "insert into agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock','[]',3,12000,250,1,0,0)",
).run();
const homeId = db.prepare("select id from agents where slug='home'").get().id;

function insertStation(device, agentId, mode) {
  const key = `sk-station-${device}-testkey1234567890`;
  db.prepare(
    'insert or ignore into stations(device,key_hash,room,alfred_mode,agent_id,created_at,updated_at) values(?,?,?,?,?,0,0)',
  ).run(device, hashStationKey(key), null, mode, agentId);
  // станция живёт в БД между тестами файла — режим обновляем явно
  db.prepare('update stations set alfred_mode=?, agent_id=? where device=?').run(mode, agentId, device);
  return key;
}

const DEV = '192.168.88.48-5555';

const {withMockHa} = await import('./alfred-ha-fixture.mjs');

function makeLive() {
  const actionCalls = [];
  const live = new AlfredLiveExecutor(withMockHa({
    cfg: {
      stations: [DEV],
      devices: ['pano-corridor'],
      actionTimeoutMs: 100,
      readbackTimeoutMs: 60,
      readbackBudgetMs: 120,
      readbackAttempts: 2,
      readbackBackoffMs: 10,
      pendingTtlMs: 10_000,
      stateTtlMs: 300_000,
      lastTargetTtlMs: 480_000,
    },
    action: async (id, onOff) => {
      actionCalls.push([id, onOff]);
      return { accepted: true, unreachable: false };
    },
    readback: async () => ({ on: actionCalls.at(-1)?.[1] === 'on', offline: false, at: Date.now() }),
    now: () => Date.now(),
    auditFn: () => {},
  }));
  _setLiveExecutorForTests(live);
  return { live, actionCalls };
}

function cleanup() {
  _setLiveExecutorForTests(null);
  _setAlfredDepsForTests(null);
}

_setAlfredDepsForTests({
  predict: async () => [],
  catalog: { rooms: ['Кабинет'], devices: [] },
  state: () => null,
});

const savedFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  throw new Error(`unexpected network in test: ${String(url).slice(0, 80)}`);
};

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

async function postRaw(port, key, payload) {
  const http = await import('node:http');
  return new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(payload));
  });
}
const chat = (text) => ({ model: 'agent:home', stream: false, messages: [{ role: 'user', content: text }] });

test('lanes: голый «выключи» со свежей памятью цели — гасит мох без уточнения', async () => {
  const key = insertStation(DEV, homeId, 'live');
  const { live, actionCalls } = makeLive();
  // «включи мох» уже было: состояние подтверждено, цель в памяти
  await live.execute({ deviceId: 'pano-corridor', action: 'turn_on' });
  live.setLastTarget(DEV, 'pano-corridor', 'turn_on', 'мох');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('выключи'));
      const body = JSON.parse(r.body);
      assert.equal(body.choices[0].message.content, 'Выключила мох');
      assert.deepEqual(actionCalls, [['pano-corridor', 'on'], ['pano-corridor', 'off']], 'мох погашен, не лампа');
      assert.equal(body.agent_meta?.lanes?.via, 'alfred_last_target');
    });
  } finally {
    cleanup();
  }
});

test('lanes: без свежей памяти голый «выключи» — прежний clarify-вопрос', async () => {
  const key = insertStation(DEV, homeId, 'live');
  makeLive(); // executor есть, lastTarget не ставили
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('выключи'));
      const body = JSON.parse(r.body);
      assert.match(body.choices[0].message.content, /Что именно выключить: музыку или свет/);
      assert.equal(body.agent_meta?.lanes?.lane, 'clarify');
    });
  } finally {
    cleanup();
  }
});

test('lanes: dry_run-станции память не исполняют — clarify как раньше', async () => {
  const key = insertStation(DEV, homeId, 'dry_run');
  const { live } = makeLive();
  live.setLastTarget(DEV, 'pano-corridor', 'turn_on', 'мох');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('выключи'));
      const body = JSON.parse(r.body);
      assert.match(body.choices[0].message.content, /Что именно выключить: музыку или свет/);
      assert.equal(body.agent_meta?.lanes?.lane, 'clarify');
    });
  } finally {
    cleanup();
  }
});

// Каждый тестовый файл — отдельный процесс: подменённый fetch наружу не течёт.
