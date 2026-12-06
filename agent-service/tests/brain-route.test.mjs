import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';

// BrainRouter: станция с brain='openclaw' уходит в OpenClaw Gateway;
// сбой Gateway ДО начала записи (в Половине 1 записей нет) возвращает turn
// на прежний legacy-путь; станции с brain='legacy' не затронуты.
// Конфиг — до импортов dist (config.ts читает env на загрузке).
process.env.OPENCLAW_ENABLED = '1';
process.env.OPENCLAW_BASE_URL = 'http://127.0.0.1:4292';
process.env.OPENCLAW_GATEWAY_TOKEN = 'openclaw-test-token-not-secret';
process.env.PERSONA_FILE = path.resolve('config/persona.home.yaml');

const { db, audit } = await import('../dist/db.js');
const { hashStationKey } = await import('../dist/auth.js');
const { POLICY_PROMPT } = await import('../dist/persona/safety.js');

const OC_PORT = 4292;
const OC_ANSWER = 'Ответ мозга Домового.';

db.prepare(
  "insert into agents(slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock',null,'[]',3,12000,250,1,0,0)",
).run();

function insertStation(device, brain) {
  const key = `sk-station-${device}-testkey1234567890`;
  db.prepare(
    'insert or ignore into stations(device,key_hash,room,brain,agent_id,created_at,updated_at) values(?,?,?,?,?,0,0)',
  ).run(device, hashStationKey(key), 'Детская', brain, db.prepare("select id from agents where slug='home'").get().id);
  return key;
}
const KEY_OC = insertStation('detskaya-oc', 'openclaw');
const KEY_LEGACY = insertStation('kabinet-oc', 'legacy');

// --- mock OpenClaw + LLM через глобальный fetch ---
const savedFetch = globalThis.fetch;
let ocCalls = [];
let ocMode = 'ok'; // ok | http500 | empty
let llmCalls = 0;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith(`http://127.0.0.1:${OC_PORT}`)) {
    ocCalls.push({ url: u, body: JSON.parse(opts.body ?? '{}'), headers: opts.headers });
    if (ocMode === 'http500') return new Response('gateway down', { status: 503 });
    if (ocMode === 'empty') {
      return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] });
    }
    return Response.json({
      choices: [{ index: 0, message: { role: 'assistant', content: OC_ANSWER }, finish_reason: 'stop' }],
      model: 'openclaw/default',
    });
  }
  if (u.startsWith('http://mock.invalid')) {
    llmCalls++;
    const body = JSON.parse(opts.body ?? '{}');
    // Первый вызов раннера всегда стримится (chatStream) — отдаём SSE.
    if (body.stream) {
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'ответ модели' } }] })}\n\n` +
          'data: [DONE]\n\n',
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

// Вызов самого приложения — через node:http: глобальный fetch застаблен,
// и запросы к 127.0.0.1:<тестовый порт> не должны попадать в стаб.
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

test('brain=openclaw: ответ из Gateway, служебный system (lane-маркер) без персоны, brain в meta', async () => {
  ocCalls = []; ocMode = 'ok'; llmCalls = 0;
  await withApp(async (base) => {
    const j = await ask(base, KEY_OC, 'привет');
    assert.equal(j.choices[0].message.content, OC_ANSWER);
    assert.equal(j.agent_meta.brain, 'openclaw');
    assert.equal(ocCalls.length, 1);
    assert.equal(llmCalls, 0, 'legacy runner must not be called');
    const body = ocCalls[0].body;
    assert.equal(body.model, 'openclaw/default');
    assert.equal(body.stream, false);
    assert.equal(body.user, undefined, 'stateless: no session user');
    assert.equal(body.tools, undefined, 'no tools in Half 1');
    assert.equal(body.messages[0].role, 'system');
    assert.ok(body.messages[0].content.startsWith('[station-lane:'), 'lane-маркер первым в system');
    assert.ok(!body.messages[0].content.includes('Домовой'), 'персона не вставляется: она в workspace-файлах гейтвея');
    assert.ok(!body.messages[0].content.includes(POLICY_PROMPT.slice(0, 40)), 'policy добавляет facade на model-запросе, не brain');
    assert.equal(ocCalls[0].headers.Authorization, 'Bearer openclaw-test-token-not-secret');
  });
});

test('сбой Gateway (HTTP 503) → честный legacy fallback, audit brain.fallback', async () => {
  ocCalls = []; ocMode = 'http500'; llmCalls = 0;
  await withApp(async (base) => {
    const j = await ask(base, KEY_OC, 'привет');
    assert.equal(j.agent_meta.brain, 'legacy_fallback');
    assert.equal(j.choices[0].message.content, 'ответ модели');
    assert.ok(llmCalls >= 1, 'legacy runner answered');
  });
  const ev = db.prepare("select meta from audit where event='brain.fallback' order by id desc limit 1").get();
  assert.ok(ev && ev.meta.includes('HTTP 503'));
});

test('пустой ответ Gateway → legacy fallback', async () => {
  ocCalls = []; ocMode = 'empty'; llmCalls = 0;
  await withApp(async (base) => {
    const j = await ask(base, KEY_OC, 'привет');
    assert.equal(j.agent_meta.brain, 'legacy_fallback');
    assert.equal(j.choices[0].message.content, 'ответ модели');
  });
});

test('brain=legacy: Gateway не вызывается вообще', async () => {
  ocCalls = []; ocMode = 'ok'; llmCalls = 0;
  await withApp(async (base) => {
    const j = await ask(base, KEY_LEGACY, 'привет');
    assert.equal(j.agent_meta.brain, 'legacy');
    assert.equal(ocCalls.length, 0);
    assert.ok(llmCalls >= 1);
  });
});

// Восстановление — ТОЛЬКО после всех тестов: глобальный fetch застаблен на
// top-level, а колбэки test() выполняются после завершения evaluate модуля.
test.after(() => {
  globalThis.fetch = savedFetch;
});
