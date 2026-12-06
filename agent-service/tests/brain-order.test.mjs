import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';

// Порядок путей (владелец, 26.11.2026, «Альфред первый, мозг — эскалация»):
//  1) Alfred fast path ПЕРВЫМ: распознал домашнее намерение (включи/выключи
//     одиночный свет) — исполняет сам, Gateway не зовётся, ответ короткий;
//     работает одинаково для brain='openclaw' и brain='legacy';
//  2) не распознал (predict пуст) — ход ЭСКАЛИРУЕТСЯ в мозг: brain+tools,
//     мутация от реестра (operation_id), в аудите brain.escalate с причиной;
//  3) не распознал + сбой мозга ДО записи → legacy-раннер, НО с бюджетом —
//     ОСТАТКОМ хода, а не свежими 12 с (инцидент 26.11.2026: 9.2+7.4=16.6 с
//     > 15 с окна станции → vins timeout → карточка «Ошибка моста» вместо
//     ответа). Остатка меньше пола — короткий честный ответ без раннера;
//  4) brain='legacy' + не распознал → прежний раннер, Gateway не зовётся.
// Один бюджет хода из SQLite: Альфред → мозг → фолбэк делят одно окно.
// Исполненная мутация никогда не подменяется ошибкой: сбой follow-up после
// записи → честный ответ по tool result (§3.9), раннер не переигрывает.
// Конфиг — до импортов dist (config.ts читает env на загрузке).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-order-'));
const bindings = path.join(dir, 'bindings.json');
fs.writeFileSync(
  bindings,
  JSON.stringify([
    { type: 'light', phrase: 'мох', deviceId: 'dev-moss' },
  ]),
);
process.env.ALFRED_CONFIRMED_BINDINGS_FILE = bindings;
process.env.OPENCLAW_ENABLED = '1';
process.env.OPENCLAW_BASE_URL = 'http://127.0.0.1:4296';
process.env.OPENCLAW_GATEWAY_TOKEN = 'openclaw-test-token-not-secret';
process.env.PERSONA_FILE = path.resolve('config/persona.home.yaml');

const { db } = await import('../dist/db.js');
const { hashStationKey } = await import('../dist/auth.js');
const { AlfredLiveExecutor, _setLiveExecutorForTests } = await import('../dist/alfred/live.js');
const { _setAlfredDepsForTests } = await import('../dist/alfred/service.js');

const OC_PORT = 4296;
const FINAL = 'Мох включил, как просили.';

db.prepare(
  "insert into agents(slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock',null,?,3,12000,250,1,0,0)",
).run(JSON.stringify(['*']));
const homeId = db.prepare("select id from agents where slug='home'").get().id;

function insertStation(device, brain) {
  const key = `sk-station-${device}-testkey1234567890`;
  db.prepare(
    'insert or ignore into stations(device,key_hash,room,brain,agent_id,alfred_mode,created_at,updated_at) values(?,?,?,?,?,?,0,0)',
  ).run(device, hashStationKey(key), 'Кабинет', brain, homeId, 'live');
  return key;
}
const KEY_OC = insertStation('oc-live-48', 'openclaw');
const KEY_LEGACY = insertStation('legacy-live-48', 'legacy');

// --- stub live-исполнителя: реальный AlfredLiveExecutor с spy-deps ---
// Новый экземпляр на тест: confirmed-кэш не должен переносить состояние.
const {withMockHa} = await import('./alfred-ha-fixture.mjs');

function makeLive() {
  const executeCalls = [];
  const actionCalls = [];
  const live = new AlfredLiveExecutor(withMockHa({
    cfg: {
      stations: ['oc-live-48', 'legacy-live-48'],
      devices: ['dev-moss'],
      actionTimeoutMs: 100,
      readbackTimeoutMs: 100,
      readbackBudgetMs: 100,
      pendingTtlMs: 10_000,
      stateTtlMs: 300_000,
    },
    action: async (id, onOff) => {
      actionCalls.push([id, onOff]);
      return { accepted: true, unreachable: false };
    },
    readback: async () => ({ on: actionCalls.at(-1)?.[1] === 'on', offline: false, at: Date.now() }),
  }));
  // Обёртка: видеть operation_id (реестр передаёт, fast path — нет).
  const origExecute = live.execute.bind(live);
  live.execute = async (input) => {
    executeCalls.push(input);
    return origExecute(input);
  };
  _setLiveExecutorForTests(live);
  return { executeCalls, actionCalls };
}

// predict переключаемый: распознал / не распознал.
let predictOut = [{ action: 'turn_on', slots: [{ entity: 'device', value: 'мох', confidence: 0.98 }], confidence: 0.97 }];
_setAlfredDepsForTests({
  predict: async () => predictOut,
  catalog: {
    rooms: ['Кабинет'],
    devices: [{ id: 'dev-moss', name: 'Мох', aliases: ['мох'], room: 'Кабинет', canPower: true }],
  },
  state: () => null,
  now: () => Date.now(),
});

// --- mock OpenClaw + LLM через глобальный fetch ---
const savedFetch = globalThis.fetch;
let ocCalls = [];
let ocMode = 'plain'; // plain | tool | toolfail | http500 | hang
let llmCalls = 0;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith(`http://127.0.0.1:${OC_PORT}`)) {
    ocCalls.push({ url: u, body: JSON.parse(opts.body ?? '{}') });
    if (ocMode === 'http500') return new Response('gateway down', { status: 503 });
    // Мозг завис: реальный fetch падает по AbortSignal клиента — честно
    // эмулируем (инцидент: model-вызов не успел за остаток бюджета хода).
    if (ocMode === 'hang' && ocCalls.length === 1) {
      return new Promise((_, reject) => {
        const abort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        if (opts.signal) {
          if (opts.signal.aborted) return abort();
          opts.signal.addEventListener('abort', abort, { once: true });
        }
        setTimeout(abort, 15_000); // страховка, если сигнала нет
      });
    }
    // Первый вызов — tool_calls; toolfail: follow-up падает 503 (после записи).
    if ((ocMode === 'tool' || ocMode === 'toolfail') && ocCalls.length === 1) {
      return Response.json({
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'light.set', arguments: '{"light":"мох","on":true}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
        model: 'openclaw/default',
      });
    }
    if (ocMode === 'toolfail' && ocCalls.length === 2) {
      return new Response('gateway down after mutation', { status: 503 });
    }
    return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: FINAL }, finish_reason: 'stop' }], model: 'openclaw/default' });
  }
  if (u.startsWith('http://mock.invalid')) {
    llmCalls++;
    const body = JSON.parse(opts.body ?? '{}');
    if (body.stream) {
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'ответ модели' } }] })}\n\n` + 'data: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'ответ модели' } }] });
  }
  return new Response('unexpected network', { status: 500 });
};

async function withApp(fn) {
  const express = (await import('express')).default;
  const { dataRouter } = await import('../dist/routes/data.js');
  const app = express();
  app.use(express.json());
  app.use(dataRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

async function ask(base, key, text) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve(JSON.parse(data)));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'agent:home', messages: [{ role: 'user', content: text }] }));
  });
}

const auditBefore = () => db.prepare('select coalesce(max(id),0) as m from audit').get().m;
const countAfter = (event, before) => db.prepare('select count(*) as c from audit where event=? and id>?').get(event, before).c;
const lastAudit = (event) => db.prepare("select meta from audit where event=? order by id desc limit 1").get(event);

test('alfred первый: распознал → исполняет сам, Gateway не зовётся (openclaw-станция)', async () => {
  ocCalls = []; ocMode = 'tool'; llmCalls = 0; predictOut = [{ action: 'turn_on', slots: [{ entity: 'device', value: 'мох', confidence: 0.98 }], confidence: 0.97 }];
  const { executeCalls } = makeLive();
  const before = auditBefore();
  await withApp(async (base) => {
    const j = await ask(base, KEY_OC, 'включи мох');
    assert.equal(j.choices[0].message.content, 'Включаю', 'короткий ответ fast path');
    assert.equal(j.agent_meta.alfred.mode, 'live');
    assert.equal(j.agent_meta.alfred.outcome, 'executed');
    assert.equal(j.agent_meta.brain, undefined, 'мозг не участвовал');
    assert.equal(ocCalls.length, 0, 'Gateway не вызывался');
    assert.equal(llmCalls, 0, 'legacy runner не запускался');
  });
  // Мутация — от fast path: operation_id реестром НЕ передавался
  assert.equal(executeCalls.length, 1);
  assert.equal(executeCalls[0].deviceId, 'dev-moss');
  assert.equal(executeCalls[0].operation_id, undefined, 'fast path вызывает без operation_id');
  assert.equal(countAfter('brain.escalate', before), 0, 'эскалации не было');
});

test('эскалация: не распознал → мозг с tools, мутация от реестра, brain.escalate в аудите', async () => {
  ocCalls = []; ocMode = 'tool'; llmCalls = 0; predictOut = [];
  const { executeCalls } = makeLive();
  await withApp(async (base) => {
    const j = await ask(base, KEY_OC, 'что сейчас со светом');

    const second = ocCalls[1]?.body;
    const toolMsg = second?.messages?.find((m) => m.role === 'tool');


    assert.equal(j.agent_meta.brain, 'openclaw', 'ход ушёл в мозг');
    assert.equal(j.agent_meta.mutated, true);
    assert.equal(j.agent_meta.tools[0].name, 'light.set');
    assert.equal(j.agent_meta.tools[0].outcome, 'executed');
    assert.equal(j.choices[0].message.content, FINAL);
    assert.equal(ocCalls.length, 2, 'model-ход с tools + follow-up');
    assert.equal(llmCalls, 0, 'legacy runner не запускался');
  });
  // Мутация — от реестра (operation_id передан)
  assert.equal(executeCalls.length, 1);
  assert.equal(executeCalls[0].deviceId, 'dev-moss');
  assert.match(executeCalls[0].operation_id, /^[0-9a-f-]{36}$/, 'operation_id от реестра');
  assert.ok(executeCalls[0].stationId > 0, 'brain passes the authenticated station to the executor');
  const ev = lastAudit('brain.escalate');
  assert.ok(ev, 'audit brain.escalate записан');
  assert.ok(ev.meta.includes('"reason"'), 'в аудите есть причина эскалации');
  const second = ocCalls[1].body;
  const tool = second.messages.find((m) => m.role === 'tool');
  assert.equal(JSON.parse(tool.content).outcome, 'executed');
});

test('эскалация + сбой мозга ДО записи → legacy-раннер с ОСТАТКОМ бюджета хода', async () => {
  ocCalls = []; ocMode = 'http500'; llmCalls = 0; predictOut = [];
  makeLive();
  const before = auditBefore();
  await withApp(async (base) => {
    const j = await ask(base, KEY_OC, 'что сейчас со светом');
    assert.equal(j.agent_meta.brain, 'legacy_fallback');
    assert.ok(llmCalls >= 1, 'legacy runner взял ход');
    assert.ok(j.usage !== undefined || j.choices[0].message.content !== undefined);
  });
  const ev = lastAudit('brain.fallback');
  assert.ok(ev, 'audit brain.fallback записан');
  assert.ok(ev.meta.includes('503'), 'причина — сбой gateway');
  // Бюджет раннера = остаток хода (мозг съел мгновенно мало), НЕ свежие 12 с
  const start = lastAudit('agent.start');
  const budgetMs = JSON.parse(start.meta).budgetMs;
  assert.ok(budgetMs < 12000, `раннер унаследовал остаток, а не свежий бюджет (факт: ${budgetMs})`);
  assert.ok(budgetMs > 11000, `остаток почти полный после мгновенного сбоя (факт: ${budgetMs})`);
  assert.equal(countAfter('brain.fallback', before), 1);
});

test('мозг съел бюджет хода → короткий честный ответ БЕЗ раннера (инцидент vins 15 с)', async () => {
  ocCalls = []; ocMode = 'hang'; llmCalls = 0; predictOut = [];
  makeLive();
  // Минимум станции 8 с: мозг (hang) умрёт на своём остатке ~5,2 с,
  // на раннер останется < FALLBACK_FLOOR_MS → короткий ответ.
  db.prepare("update stations set voice_budget_s=8 where device='oc-live-48'").run();
  const before = auditBefore();
  try {
    await withApp(async (base) => {
      const j = await ask(base, KEY_OC, 'выключи свет');
      // Не ошибка, не карточка: честный короткий ответ в окне станции
      assert.equal(j.choices[0].message.content, 'Не успела ответить, повтори, пожалуйста');
      assert.equal(j.agent_meta.brain, 'legacy_fallback');
      assert.equal(j.agent_meta.finish, 'answer');
      assert.ok(j.agent_meta.ms_total >= 4900, `ms_total честно включает попытку мозга (факт: ${j.agent_meta.ms_total})`);
      assert.equal(llmCalls, 0, 'раннер не звался — времени не осталось');
      assert.equal(ocCalls.length, 1, 'мозг сделал ровно одну попытку');
    });
    const ev = lastAudit('brain.fallback');
    assert.ok(ev.meta.includes('"note":"short_answer"'), 'аудит помечает короткий ответ');
    assert.ok(ev.meta.includes('deadline expired'), 'причина — модель не успела');
  } finally {
    db.prepare("update stations set voice_budget_s=NULL where device='oc-live-48'").run();
  }
});

test('мутация исполнена + сбой follow-up → ответ по факту («Включаю»), не ошибка и не раннер', async () => {
  ocCalls = []; ocMode = 'toolfail'; llmCalls = 0; predictOut = [];
  const { executeCalls } = makeLive();
  const before = auditBefore();
  await withApp(async (base) => {
    const j = await ask(base, KEY_OC, 'включи мох');
    // Свет ВКЛЮЧЕН: ответ отражает исполнение, ошибка моста его не подменяет
    assert.equal(j.choices[0].message.content, 'Включаю');
    assert.equal(j.agent_meta.brain, 'openclaw');
    assert.equal(j.agent_meta.mutated, true);
    assert.equal(j.agent_meta.finish, 'answer');
    assert.equal(j.agent_meta.tools[0].name, 'light.set');
    assert.equal(j.agent_meta.tools[0].outcome, 'executed');
    assert.equal(ocCalls.length, 2, 'model-ход + упавший follow-up');
    assert.equal(llmCalls, 0, 'раннер не переигрывает исполненную мутацию (§3.9)');
  });
  assert.match(executeCalls[0].operation_id, /^[0-9a-f-]{36}$/, 'мутация от реестра с operation_id');
  assert.equal(countAfter('brain.no_fallback_after_mutation', before), 1, 'запрет фолбэка зафиксирован');
  assert.equal(countAfter('brain.fallback', before), 0, 'фолбэка после записи не было');
});

test('brain=legacy: fast path первым, Gateway не зовётся', async () => {
  ocCalls = []; ocMode = 'tool'; llmCalls = 0; predictOut = [{ action: 'turn_on', slots: [{ entity: 'device', value: 'мох', confidence: 0.98 }], confidence: 0.97 }];
  const { executeCalls } = makeLive();
  await withApp(async (base) => {
    const j = await ask(base, KEY_LEGACY, 'включи мох');
    assert.equal(j.choices[0].message.content, 'Включаю');
    assert.equal(j.agent_meta.alfred.mode, 'live');
    assert.equal(j.agent_meta.brain, undefined, 'мозг не участвовал');
    assert.equal(ocCalls.length, 0, 'Gateway не вызывался');
    assert.equal(llmCalls, 0, 'legacy runner не понадобился');
  });
  assert.equal(executeCalls.length, 1);
  assert.equal(executeCalls[0].operation_id, undefined, 'исполнял fast path');
});

test('brain=legacy + не распознал → прежний раннер, Gateway не зовётся', async () => {
  ocCalls = []; ocMode = 'plain'; llmCalls = 0; predictOut = [];
  makeLive();
  const before = auditBefore();
  await withApp(async (base) => {
    const j = await ask(base, KEY_LEGACY, 'что сейчас со светом');
    assert.ok(llmCalls >= 1, 'раннер взял ход');
    assert.equal(ocCalls.length, 0, 'Gateway не вызывался');
    assert.ok(j.choices[0].message.content.length > 0);
  });
  assert.equal(countAfter('brain.escalate', before), 0, 'эскалация только для openclaw-станций');
});

test.after(() => {
  globalThis.fetch = savedFetch;
  _setLiveExecutorForTests(null);
  _setAlfredDepsForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});
