import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ToolRegistry (Половина 2, openclaw-control-plane.md §2–§3): descriptors из
// подтверждённых привязок, `*` = read+write без device allowlist на уровне
// реестра, строгая валидация аргументов, operation_id до исполнителя,
// dry_run-блок без исполнителя, честные исходы, дедлайн → unconfirmed.
// Конфиг — до импортов dist.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-registry-'));
const bindings = path.join(dir, 'bindings.json');
process.env.ALFRED_CONFIRMED_BINDINGS_FILE = bindings;
process.env.OPENCLAW_ENABLED = '1';

fs.writeFileSync(
  bindings,
  JSON.stringify([
    { type: 'light', room: 'кухня', deviceId: 'dev-kitchen' },
    { type: 'light', room: 'коридор', deviceId: 'dev-corridor' },
    { type: 'light', phrase: 'мох', deviceId: 'dev-corridor' },
    { type: 'light', phrase: 'подсветка мха', deviceId: 'dev-corridor' },
  ]),
);

const { db } = await import('../dist/db.js');
const { AlfredLiveExecutor } = await import('../dist/alfred/live.js');
const {
  registrySnapshot,
  projectClientTools,
  registryLights,
  executeToolCall,
  _setToolRegistryExecutorForTests,
} = await import('../dist/tools/registry.js');

function agentWithTools(toolsJson) {
  db.prepare(
    'insert or replace into agents(id,slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values(77,\'reg\',\'\',\'m\',null,?,3,12000,250,1,0,0)',
  ).run(toolsJson);
  return db.prepare('select * from agents where id=77').get();
}
const agent = agentWithTools('["*"]');
db.prepare('insert or replace into stations(id,device,key_hash,brain,agent_id,created_at,updated_at) values(77,\'reg-station\',null,\'openclaw\',77,0,0)').run();
const station = db.prepare('select * from stations where id=77').get();

const ctx = (extra = {}) => ({
  station,
  agent,
  mutations: 'allow',
  remainingMs: () => 8000,
  turnId: 'test-turn',
  ...extra,
});

// --- stub исполнителя (Alfred live-фасад) ---
let execCalls = [];
let execOutcome = { outcome: 'executed', text: 'Включаю', ms: 42, via: 'cloud' };
let execDelayMs = 0;
let probeMap = {};
let cacheMap = {};
const stubExecutor = {
  execute: async (input) => {
    execCalls.push(input);
    if (execDelayMs) await new Promise((r) => setTimeout(r, execDelayMs));
    return { ...execOutcome, deviceId: input.deviceId, action: input.action };
  },
  probe: async (deviceId) => {
    execCalls.push({ probe: deviceId });
    return probeMap[deviceId] ?? null;
  },
  get: (deviceId) => cacheMap[deviceId] ?? null,
};
_setToolRegistryExecutorForTests(stubExecutor);

test('light.set via real Alfred rejects an unmapped station device without local/cloud fallback', async () => {
  const ex = new AlfredLiveExecutor({
    local: { handles: () => assert.fail('local fallback consulted') },
    action: async () => assert.fail('cloud write attempted'),
  });
  _setToolRegistryExecutorForTests(ex);
  try {
    const r = await executeToolCall(registrySnapshot(agent), 'light.set', { light: 'кухня', on: true }, ctx());
    assert.equal(r.outcome, 'rejected');
    assert.equal(r.mutated, false);
  } finally { _setToolRegistryExecutorForTests(stubExecutor); }
});

test.after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

test('registryLights: комнаты канонические, фразы — алиасы того же устройства', () => {
  const lights = registryLights();
  assert.equal(lights.length, 2);
  const corridor = lights.find((l) => l.deviceId === 'dev-corridor');
  assert.equal(corridor.name, 'коридор');
  assert.ok(corridor.aliases.includes('мох'));
  assert.ok(corridor.aliases.includes('подсветка мха'));
  assert.equal(lights.find((l) => l.deviceId === 'dev-kitchen').name, 'кухня');
});

test('snapshot: `*` даёт read+write; поимённо — только названные; enum из каталога', () => {
  const snap = registrySnapshot(agentWithTools('["*"]'));
  assert.equal(snap.tools.length, 2);
  const lightSet = snap.tools.find((t) => t.name === 'light.set');
  assert.equal(lightSet.side_effect, 'write');
  assert.equal(lightSet.reversibility, 'reversible');
  assert.equal(lightSet.confirmation, 'none');
  assert.equal(lightSet.readback, 'required');
  assert.equal(lightSet.executor, 'home_facade');
  const enumNames = lightSet.input_schema.properties.light.enum;
  for (const n of ['кухня', 'коридор', 'мох', 'подсветка мха']) assert.ok(enumNames.includes(n), n);

  const named = registrySnapshot(agentWithTools('["light.set"]'));
  assert.equal(named.tools.length, 1);
  assert.equal(named.tools[0].name, 'light.set');

  const none = registrySnapshot(agentWithTools('[]'));
  assert.equal(none.tools.length, 0);
  assert.equal(none.version, 'empty');
});

test('snapshot: нет привязок — инструменты не проектируются (fail-safe)', () => {
  fs.writeFileSync(bindings, JSON.stringify([]));
  const snap = registrySnapshot(agentWithTools('["*"]'));
  assert.equal(snap.tools.length, 0);
  assert.equal(snap.version, 'no-lights');
  fs.writeFileSync(
    bindings,
    JSON.stringify([
      { type: 'light', room: 'кухня', deviceId: 'dev-kitchen' },
      { type: 'light', room: 'коридор', deviceId: 'dev-corridor' },
      { type: 'light', phrase: 'мох', deviceId: 'dev-corridor' },
      { type: 'light', phrase: 'подсветка мха', deviceId: 'dev-corridor' },
    ]),
  );
});

test('projectClientTools: OpenAI-форма для клиентского tool-контракта', () => {
  const snap = registrySnapshot(agentWithTools('["*"]'));
  const projected = projectClientTools(snap);
  assert.equal(projected.length, 2);
  assert.equal(projected[0].type, 'function');
  assert.equal(projected[0].function.name, 'light.set');
  assert.ok(projected[0].function.description.length > 0);
  assert.equal(projected[0].function.parameters.required.length, 2);
});

test('light.set: operation_id создаёт сервер, исполнитель получает его, mutated=true', async () => {
  execCalls = [];
  const snap = registrySnapshot(agent);
  const res = await executeToolCall(snap, 'light.set', { light: 'кухня', on: true }, ctx());
  assert.equal(res.ok, true);
  assert.equal(res.outcome, 'executed');
  assert.equal(res.mutated, true);
  assert.equal(res.voice, 'Включаю');
  assert.match(res.operationId, /^[0-9a-f-]{36}$/);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].deviceId, 'dev-kitchen');
  assert.equal(execCalls[0].action, 'turn_on');
  assert.equal(execCalls[0].operation_id, res.operationId, 'operation_id до исполнителя');
  const payload = JSON.parse(res.text);
  assert.equal(payload.outcome, 'executed');
  assert.equal(payload.operation_id, res.operationId);
  const rows = db.prepare("select meta from audit where event='tools.call' order by id desc limit 2").all();
  assert.ok(rows[1].meta.includes('"started":true'));
  assert.ok(rows[0].meta.includes('"outcome":"executed"'));
  assert.ok(rows[0].meta.includes('"ms":42'), 'ms исполнителя в audit');
});

test('light.set: алиас фразы резолвится в то же устройство', async () => {
  execCalls = [];
  const snap = registrySnapshot(agent);
  const res = await executeToolCall(snap, 'light.set', { light: 'мох', on: false }, ctx());
  assert.equal(res.outcome, 'executed');
  assert.equal(execCalls[0].deviceId, 'dev-corridor');
  assert.equal(execCalls[0].action, 'turn_off');
});

test('light.set: неизвестный свет и плохие аргументы отклоняются ДО исполнителя', async () => {
  execCalls = [];
  const snap = registrySnapshot(agent);
  const bad = [
    { light: 'гараж', on: true },
    { light: 'кухня' },
    { light: 'кухня', on: 'да' },
    { light: 'кухня', on: true, extra: 1 },
    'включи',
    undefined,
  ];
  for (const args of bad) {
    const res = await executeToolCall(snap, 'light.set', args, ctx());
    assert.equal(res.outcome, 'rejected', JSON.stringify(args));
    assert.equal(res.ok, false);
  }
  assert.equal(execCalls.length, 0, 'исполнитель не вызывался');
  const unknownTool = await executeToolCall(snap, 'nope.tool', {}, ctx());
  assert.equal(unknownTool.outcome, 'rejected');
});

test('light.set: dry_run блокирует запись честным текстом, без исполнителя', async () => {
  execCalls = [];
  const snap = registrySnapshot(agent);
  const res = await executeToolCall(snap, 'light.set', { light: 'кухня', on: true }, ctx({ mutations: 'block' }));
  assert.equal(res.ok, false);
  assert.equal(res.outcome, 'rejected');
  assert.ok(res.text.includes('blocked'));
  assert.equal(res.mutated, undefined);
  assert.equal(execCalls.length, 0);
});

test('light.set: no_op не считается начатой мутацией, unconfirmed — считается', async () => {
  execOutcome = { outcome: 'no_op', text: 'Уже горит', ms: 10, via: 'cloud' };
  const snap = registrySnapshot(agent);
  const noop = await executeToolCall(snap, 'light.set', { light: 'кухня', on: true }, ctx());
  assert.equal(noop.outcome, 'no_op');
  assert.equal(noop.mutated, false);
  execOutcome = { outcome: 'unconfirmed', text: 'Не уверена, что включилась', ms: 10, via: 'cloud' };
  const unc = await executeToolCall(snap, 'light.set', { light: 'кухня', on: true }, ctx());
  assert.equal(unc.outcome, 'unconfirmed');
  assert.equal(unc.mutated, true);
  assert.equal(unc.ok, false);
  execOutcome = { outcome: 'executed', text: 'Включаю', ms: 42, via: 'cloud' };
});

test('light.set: дедлайн во время мутации → unconfirmed, повторной записи нет', async () => {
  execCalls = [];
  execDelayMs = 2000;
  const snap = registrySnapshot(agent);
  const res = await executeToolCall(snap, 'light.set', { light: 'кухня', on: true }, ctx({ remainingMs: () => 60 }));
  assert.equal(res.outcome, 'unconfirmed');
  assert.equal(res.mutated, true);
  assert.match(res.operationId, /^[0-9a-f-]{36}$/);
  assert.equal(execCalls.length, 1, 'ровно одна попытка');
  execDelayMs = 0;
});

test('home.status: probe по каждому свету, unknown остаётся unknown', async () => {
  execCalls = [];
  probeMap = { 'dev-kitchen': { on: true, at: 1 } };
  const snap = registrySnapshot(agent);
  const res = await executeToolCall(snap, 'home.status', {}, ctx());
  assert.equal(res.ok, true);
  const payload = JSON.parse(res.text);
  const kitchen = payload.lights.find((l) => l.light === 'кухня');
  const corridor = payload.lights.find((l) => l.light === 'коридор');
  assert.equal(kitchen.state, 'on');
  assert.equal(corridor.state, 'unknown');
  assert.equal(execCalls.filter((c) => c.probe).length, 2);
});

test('home.status: подтверждённый кэш исполнителя beats probe', async () => {
  execCalls = [];
  probeMap = {};
  cacheMap = { 'dev-kitchen': { on: false, at: Date.now() } };
  const snap = registrySnapshot(agent);
  const res = await executeToolCall(snap, 'home.status', {}, ctx());
  const payload = JSON.parse(res.text);
  assert.equal(payload.lights.find((l) => l.light === 'кухня').state, 'off', 'из кэша');
  assert.equal(payload.lights.find((l) => l.light === 'коридор').state, 'unknown', 'нет кэша → проба → unknown');
  assert.equal(execCalls.filter((c) => c.probe).length, 1, 'probe только для света без кэша');
  assert.ok(res.voice.includes('выключен'));
  cacheMap = {};
});

test('home.status: точечный запрос одного света', async () => {
  execCalls = [];
  probeMap = { 'dev-kitchen': { on: true, at: 1 } };
  const snap = registrySnapshot(agent);
  const res = await executeToolCall(snap, 'home.status', { light: 'кухня' }, ctx());
  const payload = JSON.parse(res.text);
  assert.equal(payload.lights.length, 1);
  assert.equal(payload.lights[0].light, 'кухня');
});
