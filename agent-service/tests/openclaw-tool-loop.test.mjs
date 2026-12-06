import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';

// Половина 2 — tool-loop OpenClaw-хода (openclaw-control-plane.md §2–§3,
// §3.4, §3.9, §5): проекция реестра в tools запроса, исполнение client
// tools ТОЛЬКО в agent-service через live-исполнитель, follow-up с role:tool
// на каждый tool_call_id, ровно одна мутация за ход, dry_run-блок до
// исполнителя, после начала записи legacy-fallback запрещён, при повторных
// tool_calls — честный прямой ответ последним tool result.
// Конфиг — до импортов dist (config.ts читает env на загрузке).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-tools-'));
const bindings = path.join(dir, 'bindings.json');
fs.writeFileSync(
  bindings,
  JSON.stringify([
    { type: 'light', room: 'кухня', deviceId: 'dev-kitchen' },
    { type: 'light', room: 'коридор', deviceId: 'dev-corridor' },
    { type: 'light', phrase: 'мох', deviceId: 'dev-corridor' },
  ]),
);
process.env.ALFRED_CONFIRMED_BINDINGS_FILE = bindings;
process.env.OPENCLAW_ENABLED = '1';
process.env.OPENCLAW_BASE_URL = 'http://127.0.0.1:4294';
process.env.OPENCLAW_GATEWAY_TOKEN = 'openclaw-test-token-not-secret';
process.env.PERSONA_FILE = path.resolve('config/persona.home.yaml');

const { db } = await import('../dist/db.js');
const { hashStationKey } = await import('../dist/auth.js');
const { _setToolRegistryExecutorForTests } = await import('../dist/tools/registry.js');

const OC_PORT = 4294;
const FINAL = 'Свет на кухне включил.';

db.prepare(
  "insert into agents(slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock',null,'[\"*\"]',3,12000,250,1,0,0)",
).run();
const homeId = db.prepare("select id from agents where slug='home'").get().id;

function insertStation(device, extra = {}) {
  const key = `sk-station-${device}-testkey1234567890`;
  db.prepare(
    'insert or ignore into stations(device,key_hash,room,brain,agent_id,alfred_mode,created_at,updated_at) values(?,?,?,?,?,?,0,0)',
  ).run(device, hashStationKey(key), extra.room ?? 'Детская', 'openclaw', homeId, extra.alfred_mode ?? 'off');
  return key;
}
const KEY = insertStation('detskaya-tools');
const KEY_DRY = insertStation('detskaya-tools-dry', { alfred_mode: 'dry_run' });

// --- stub live-исполнителя (Alfred/Home-фасад) ---
let execCalls = [];
_setToolRegistryExecutorForTests({
  execute: async (input) => {
    execCalls.push(input);
    return { outcome: 'executed', text: 'Включаю', deviceId: input.deviceId, action: input.action, ms: 42, via: 'cloud' };
  },
  probe: async (deviceId) => {
    execCalls.push({ probe: deviceId });
    return deviceId === 'dev-kitchen' ? { on: true, at: 1 } : null;
  },
  get: () => null,
});

// --- mock OpenClaw + LLM через глобальный fetch ---
const savedFetch = globalThis.fetch;
let ocCalls = [];
let ocMode = 'plain'; // plain | tool | tool_twice | tool_then_500 | status | unknown
let llmCalls = 0;
function toolCallMsg(calls, content = '') {
  return {
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content, tool_calls: calls },
        finish_reason: 'tool_calls',
      },
    ],
    model: 'openclaw/default',
  };
}
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith(`http://127.0.0.1:${OC_PORT}`)) {
    ocCalls.push({ url: u, body: JSON.parse(opts.body ?? '{}'), headers: opts.headers });
    const round = ocCalls.length;
    if (ocMode === 'plain') {
      return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: FINAL }, finish_reason: 'stop' }], model: 'openclaw/default' });
    }
    if (ocMode === 'tool' && round === 1) {
      return Response.json(toolCallMsg([
        { id: 'call_1', type: 'function', function: { name: 'light.set', arguments: '{"light":"кухня","on":true}' } },
      ]));
    }
    if (ocMode === 'tool_double' && round === 1) {
      return Response.json(toolCallMsg([
        { id: 'call_1', type: 'function', function: { name: 'light.set', arguments: '{"light":"кухня","on":true}' } },
        { id: 'call_2', type: 'function', function: { name: 'light.set', arguments: '{"light":"коридор","on":true}' } },
      ]));
    }
    if (ocMode === 'tool_twice') {
      return Response.json(toolCallMsg([
        { id: `call_${round}`, type: 'function', function: { name: 'light.set', arguments: '{"light":"кухня","on":true}' } },
      ]));
    }
    if (ocMode === 'tool_then_500' && round === 1) {
      return Response.json(toolCallMsg([
        { id: 'call_1', type: 'function', function: { name: 'light.set', arguments: '{"light":"кухня","on":true}' } },
      ]));
    }
    if (ocMode === 'tool_then_500' && round === 2) {
      return new Response('gateway down', { status: 503 });
    }
    if (ocMode === 'status' && round === 1) {
      return Response.json(toolCallMsg([
        { id: 'call_1', type: 'function', function: { name: 'home.status', arguments: '{}' } },
      ]));
    }
    if (ocMode === 'unknown' && round === 1) {
      return Response.json(toolCallMsg([
        { id: 'call_1', type: 'function', function: { name: 'lights.set', arguments: '{"light":"кухня","on":true}' } },
      ]));
    }
    // follow-up round: финальный текст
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

test('tool-loop: light.set → follow-up role:tool → финальный текст, одна мутация', async () => {
  ocCalls = []; ocMode = 'tool'; llmCalls = 0; execCalls = [];
  await withApp(async (base) => {
    const j = await ask(base, KEY, 'включи свет на кухне');
    assert.equal(j.choices[0].message.content, FINAL);
    assert.equal(j.agent_meta.brain, 'openclaw');
    assert.equal(j.agent_meta.mutated, true);
    assert.equal(j.agent_meta.tools.length, 1);
    assert.equal(j.agent_meta.tools[0].name, 'light.set');
    assert.equal(j.agent_meta.tools[0].outcome, 'executed');
    assert.equal(llmCalls, 0, 'legacy runner must not be called');
  });
  // Исполнитель: один вызов, operation_id создал сервер
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].deviceId, 'dev-kitchen');
  assert.equal(execCalls[0].action, 'turn_on');
  assert.match(execCalls[0].operation_id, /^[0-9a-f-]{36}$/);
  // Раунд 1: tools в запросе, подсказка реестра в system
  assert.equal(ocCalls.length, 2, 'два model-хода');
  const first = ocCalls[0].body;
  assert.equal(first.tools.length, 2, 'light.set + home.status спроецированы');
  assert.equal(first.tools[0].function.name, 'light.set');
  assert.equal(first.tool_choice, 'auto');
  assert.ok(first.messages[0].content.includes('Инструменты умного дома'), 'подсказка реестра в system');
  assert.ok(first.messages[0].content.includes('light.set'));
  // Раунд 2: follow-up с assistant.tool_calls и role:tool на каждый id
  const second = ocCalls[1].body;
  const asst = second.messages.find((m) => m.role === 'assistant' && m.tool_calls);
  assert.ok(asst, 'assistant с tool_calls в follow-up');
  assert.equal(asst.tool_calls[0].id, 'call_1');
  const tool = second.messages.find((m) => m.role === 'tool');
  assert.ok(tool, 'role:tool в follow-up');
  assert.equal(tool.tool_call_id, 'call_1');
  const payload = JSON.parse(tool.content);
  assert.equal(payload.outcome, 'executed');
  assert.match(payload.operation_id, /^[0-9a-f-]{36}$/);
  // audit: начатая и завершённая мутация с op_id
  const rows = db.prepare("select meta from audit where event='tools.call' order by id desc limit 2").all();
  assert.ok(rows[1].meta.includes('"started":true'));
  assert.ok(rows[0].meta.includes('"outcome":"executed"'));
});

test('tool-loop: ровно одна мутация за ход, вторая отклонена честно', async () => {
  ocCalls = []; ocMode = 'tool_double'; llmCalls = 0; execCalls = [];
  await withApp(async (base) => {
    const j = await ask(base, KEY, 'включи свет на кухне и в коридоре');
    assert.equal(j.agent_meta.brain, 'openclaw');
    assert.equal(j.agent_meta.mutated, true);
  });
  assert.equal(execCalls.length, 1, 'вторая мутация не исполнялась');
  const second = ocCalls[1].body;
  const tools = second.messages.filter((m) => m.role === 'tool');
  assert.equal(tools.length, 2, 'оба вызова получили role:tool');
  assert.equal(JSON.parse(tools[1].content).outcome, 'rejected');
  assert.ok(tools[1].content.includes('one mutation per turn'));
});

test('tool-loop: повторные tool_calls на финальном раунде → прямой ответ, повтора нет', async () => {
  ocCalls = []; ocMode = 'tool_twice'; llmCalls = 0; execCalls = [];
  await withApp(async (base) => {
    const j = await ask(base, KEY, 'включи свет');
    assert.equal(j.agent_meta.brain, 'openclaw');
    assert.equal(j.agent_meta.mutated, true);
    assert.equal(j.choices[0].message.content, 'Включаю', 'прямой ответ последним tool result');
    assert.equal(j.agent_meta.rounds, 2);
  });
  assert.equal(execCalls.length, 1, 'мутация не повторялась');
  assert.equal(ocCalls.length, 2, 'второй model-ход был, третьего нет');
});

test('tool-loop: dry_run блокирует запись до исполнителя', async () => {
  ocCalls = []; ocMode = 'tool'; llmCalls = 0; execCalls = [];
  await withApp(async (base) => {
    const j = await ask(base, KEY_DRY, 'включи свет на кухне');
    assert.equal(j.agent_meta.brain, 'openclaw');
    assert.equal(j.choices[0].message.content, FINAL, 'финальный текст модели после blocked');
    assert.ok(!j.agent_meta.mutated);
  });
  assert.equal(execCalls.length, 0, 'исполнитель не вызывался');
  const blocked = db.prepare("select meta from audit where event='tools.call' and meta like '%\"blocked\"%' order by id desc limit 1").get();
  assert.ok(blocked, 'audit tools.call blocked');
});

test('tool-loop: сбой Gateway после записи → legacy-fallback запрещён (§3.9)', async () => {
  ocCalls = []; ocMode = 'tool_then_500'; llmCalls = 0; execCalls = [];
  await withApp(async (base) => {
    const j = await ask(base, KEY, 'включи свет на кухне');
    assert.equal(j.agent_meta.brain, 'openclaw', 'не legacy_fallback');
    assert.equal(j.agent_meta.mutated, true);
    assert.equal(j.choices[0].message.content, 'Включаю', 'честный ответ по факту tool result');
    assert.equal(llmCalls, 0, 'legacy runner не запускался');
  });
  assert.equal(execCalls.length, 1);
  const ev = db.prepare("select meta from audit where event='brain.no_fallback_after_mutation' order by id desc limit 1").get();
  assert.ok(ev, 'audit brain.no_fallback_after_mutation');
});

test('tool-loop: home.status — чтение без мутации, голос из probe', async () => {
  ocCalls = []; ocMode = 'status'; llmCalls = 0; execCalls = [];
  await withApp(async (base) => {
    const j = await ask(base, KEY, 'что со светом');
    assert.equal(j.choices[0].message.content, FINAL);
    assert.equal(j.agent_meta.brain, 'openclaw');
    assert.equal(j.agent_meta.tools[0].name, 'home.status');
    assert.ok(!j.agent_meta.mutated, 'чтение не мутация');
  });
  assert.equal(execCalls.length, 2, 'probe по двум источникам');
  assert.ok(execCalls.every((c) => c.probe));
  const second = ocCalls[1].body;
  const tool = second.messages.find((m) => m.role === 'tool');
  const payload = JSON.parse(tool.content);
  assert.equal(payload.lights.find((l) => l.light === 'кухня').state, 'on');
  assert.equal(payload.lights.find((l) => l.light === 'коридор').state, 'unknown');
});

test('tool-loop: неизвестный инструмент отклонён, tool_call_id закрыт ответом', async () => {
  ocCalls = []; ocMode = 'unknown'; llmCalls = 0; execCalls = [];
  await withApp(async (base) => {
    const j = await ask(base, KEY, 'включи что-нибудь');
    assert.equal(j.choices[0].message.content, FINAL);
    assert.ok(!j.agent_meta.mutated);
  });
  assert.equal(execCalls.length, 0);
  const second = ocCalls[1].body;
  const tool = second.messages.find((m) => m.role === 'tool');
  assert.equal(tool.tool_call_id, 'call_1');
  assert.equal(JSON.parse(tool.content).outcome, 'rejected');
});

test.after(() => {
  globalThis.fetch = savedFetch;
  fs.rmSync(dir, { recursive: true, force: true });
});
