import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../dist/db.js';
import { hashStationKey } from '../dist/auth.js';
import { _setAlfredDepsForTests } from '../dist/alfred/service.js';
import { drainBackground } from '../dist/background.js';
import { BUILTIN_STATION_STATUS } from '../dist/mcp/builtins.js';
import { NO_CONTROL, DRY_RUN_NO_CONTROL } from '../dist/loop/control.js';

/**
 * Fail-closed для Alfred dry_run: любой passthrough (отрицание, низкая
 * уверенность, составная команда, ответ на уточнение) идёт в runner, но
 * мутирующие инструменты там НЕ исполняются. Spy на .call инструментов +
 * подсчёт сетевых обращений мимо LLM доказывают отсутствие реальных мутаций.
 * Устаревший инструмент дома не выполняется ни в одном режиме.
 */

const catalog = {
  rooms: ['Кухня', 'Гостиная'],
  devices: [
    { id: 'light-kitchen', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true },
    { id: 'light-living', name: 'Свет', aliases: ['свет'], room: 'Гостиная', canPower: true },
    { id: 'tv-living', name: 'Телевизор', aliases: ['телевизор'], room: 'Гостиная', canPower: true },
  ],
};
const pred = (action, slots = [], confidence = 0.97) => [{ action, slots, confidence }];
const dev = (value) => ({ entity: 'device', value, confidence: 0.98 });
const alfredDeps = (predict) => ({ predict, catalog, state: () => null, now: () => Date.now() });

// --- agent home с инструментами управления ---
db.prepare(
  "insert into agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock',?,3,12000,250,1,0,0)",
).run(JSON.stringify(['builtin__smart_home', 'builtin__home', 'builtin__station_status']));
const agentId = db.prepare("select id from agents where slug='home'").get().id;

function insertStation(device, room, mode) {
  const key = `sk-station-${device}-testkey1234567890`;
  db.prepare(
    'insert into stations(device,key_hash,room,alfred_mode,agent_id,created_at,updated_at) values(?,?,?,?,?,0,0)',
  ).run(device, hashStationKey(key), room, mode, agentId);
  return key;
}

// --- spies на мутирующие/читающие инструменты ---
const savedCalls = {
  station_status: BUILTIN_STATION_STATUS.call,
};
const savedFetch = globalThis.fetch;
let spy = { smart_home: [], station_status: [] };
let networkAttempts = [];
let llmScript = () => ({ content: 'ответ модели' });
let llmCalls = 0;

function resetMocks() {
  spy = { smart_home: [], station_status: [] };
  networkAttempts = [];
  llmCalls = 0;
  llmScript = () => ({ content: 'ответ модели' });
  BUILTIN_STATION_STATUS.call = async (args) => (spy.station_status.push(args), { ok: true, ms: 1, text: 'громкость 40%' });
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (!u.startsWith('http://mock.invalid')) {
      // Любое обращение мимо LLM (Яндекс IoT, панель, HA) — потенциальная мутация/сеть.
      networkAttempts.push(u);
      return new Response('unexpected network', { status: 500 });
    }
    llmCalls++;
    const body = JSON.parse(opts.body ?? '{}');
    const step = llmScript(body, llmCalls) ?? { content: 'ответ модели' };
    if (body.stream) {
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: step.content ?? '' } }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    return Response.json({
      choices: [{ finish_reason: step.tool_calls ? 'tool_calls' : 'stop', message: { content: step.content ?? null, tool_calls: step.tool_calls } }],
    });
  };
}
function restoreMocks() {
  BUILTIN_STATION_STATUS.call = savedCalls.station_status;
  globalThis.fetch = savedFetch;
  _setAlfredDepsForTests(null);
}

const tc = (name, args, id = 'call_1') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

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
  }
}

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

test('dry_run: отрицание (passthrough) — runner не исполняет мутацию, ответ честный', async () => {
  resetMocks();
  const key = insertStation('dry-neg', 'Кухня', 'dry_run');
  _setAlfredDepsForTests(alfredDeps(async () => pred('turn_off', [dev('свет')])));
  llmScript = (_body, n) => n === 1 ? { tool_calls: [tc('builtin__smart_home', { action: 'off', target: 'свет' })] } : { content: 'Команда не выполнена.' };
  try {
    await withApp(async (port) => {
      const r = await postChat(port, key, 'не выключай свет');
      assert.equal(r.status, 200);
      assert.equal(r.body.choices[0].message.content, DRY_RUN_NO_CONTROL);
      assert.deepEqual(networkAttempts, [], 'сети мимо LLM не было');
    });
  } finally {
    restoreMocks();
  }
});

test('dry_run: низкая уверенность (passthrough) — мутация заблокирована', async () => {
  resetMocks();
  const key = insertStation('dry-lowconf', 'Кухня', 'dry_run');
  _setAlfredDepsForTests(alfredDeps(async () => pred('turn_on', [dev('свет')], 0.5)));
  llmScript = (_body, n) => n === 1 ? { tool_calls: [tc('builtin__smart_home', { action: 'on', target: 'свет' })] } : { content: 'Команда не выполнена.' };
  try {
    await withApp(async (port) => {
      const r = await postChat(port, key, 'включи свет');
      assert.equal(r.body.choices[0].message.content, DRY_RUN_NO_CONTROL);
      assert.deepEqual(networkAttempts, []);
    });
  } finally {
    restoreMocks();
  }
});

test('dry_run: составная команда (passthrough) — обе мутации заблокированы', async () => {
  resetMocks();
  const key = insertStation('dry-multi', null, 'dry_run');
  _setAlfredDepsForTests(
    alfredDeps(async () => [pred('turn_on', [dev('свет')])[0], pred('turn_on', [dev('телевизор')])[0]]),
  );
  llmScript = (_body, n) => n === 1 ? ({
    tool_calls: [
      tc('builtin__smart_home', { action: 'on', target: 'свет' }, 'call_1'),
      tc('builtin__smart_home', { action: 'on', target: 'телевизор' }, 'call_2'),
    ],
  }) : { content: 'Команда не выполнена.' };
  try {
    await withApp(async (port) => {
      const r = await postChat(port, key, 'включи свет и телевизор');
      assert.equal(r.body.choices[0].message.content, DRY_RUN_NO_CONTROL);
      assert.deepEqual(networkAttempts, []);
    });
  } finally {
    restoreMocks();
  }
});

test('dry_run: ответ на уточнение runner’а не приводит к мутации', async () => {
  resetMocks();
  const key = insertStation('dry-clarify', null, 'dry_run');
  // Даже старый read-only resolve не может создать продолжение команды в runner.
  _setAlfredDepsForTests(alfredDeps(async (text) => (text === 'включи свет' ? pred('turn_on', [dev('свет')], 0.5) : pred('out_of_scope', [], 0.9))));
  llmScript = (_body, n) => n === 1 ? { tool_calls: [tc('builtin__smart_home', { action: 'resolve', target: 'включи свет' })] } : { content: 'Команда не выполнена.' };
  try {
    await withApp(async (port) => {
      const r1 = await postChat(port, key, 'включи свет');
      assert.equal(r1.body.choices[0].message.content, DRY_RUN_NO_CONTROL);
      llmScript = () => ({ content: 'Уточни вопрос.' });
      const r2 = await postChat(port, key, 'в кухне');
      assert.equal(r2.body.choices[0].message.content, 'Уточни вопрос.');
      assert.deepEqual(networkAttempts, []);
    });
  } finally {
    restoreMocks();
  }
});

test('dry_run: read-only инструменты работают (station_status исполняется)', async () => {
  resetMocks();
  const key = insertStation('dry-read', 'Кухня', 'dry_run');
  _setAlfredDepsForTests(alfredDeps(async () => pred('out_of_scope', [], 0.9)));
  llmScript = (body, n) =>
    n === 1 ? { tool_calls: [tc('builtin__station_status', {})] } : { content: 'Громкость сорок процентов.' };
  try {
    await withApp(async (port) => {
      const r = await postChat(port, key, 'что с колонкой');
      assert.equal(r.body.choices[0].message.content, 'Громкость сорок процентов.');
      assert.equal(spy.station_status.length, 1, 'read-only инструмент исполнен');
      assert.deepEqual(networkAttempts, []);
    });
  } finally {
    restoreMocks();
  }
});

test('dry_run: прямой ответ LLM с заявкой на мутацию маскируется dry_run-текстом', async () => {
  resetMocks();
  const key = insertStation('dry-mask', 'Кухня', 'dry_run');
  _setAlfredDepsForTests(alfredDeps(async () => pred('turn_off', [dev('свет')], 0.5)));
  llmScript = () => ({ content: 'Готово, выключила свет.' });
  try {
    await withApp(async (port) => {
      const r = await postChat(port, key, 'выключи свет');
      assert.equal(r.body.choices[0].message.content, DRY_RUN_NO_CONTROL);
    });
  } finally {
    restoreMocks();
  }
});

test('off и shadow: старый инструмент не исполняет мутации', async () => {
  resetMocks();
  const keyOff = insertStation('dry-off', 'Кухня', 'off');
  const keyShadow = insertStation('dry-shadow', 'Кухня', 'shadow');
  let predicted = 0;
  _setAlfredDepsForTests(alfredDeps(async () => (predicted++, pred('turn_off', [dev('свет')]))));
  llmScript = (body, n) =>
    n % 2 === 1 ? { tool_calls: [tc('builtin__smart_home', { action: 'off', target: 'свет' })] } : { content: 'Выключила.' };
  try {
    await withApp(async (port) => {
      const r1 = await postChat(port, keyOff, 'выключи свет');
      assert.equal(r1.body.choices[0].message.content, NO_CONTROL);
      const r2 = await postChat(port, keyShadow, 'выключи свет');
      assert.equal(r2.body.choices[0].message.content, NO_CONTROL);
      assert.equal(predicted, 1, 'off — модель не вызывалась; shadow — один раз фоном');
      await drainBackground();
      assert.ok(db.prepare("select meta from audit where event='alfred.shadow' order by id desc limit 1").get());
    });
  } finally {
    restoreMocks();
  }
});
