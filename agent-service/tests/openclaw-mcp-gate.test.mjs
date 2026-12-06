import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

// ЭТАП 3 openclaw-mcp: lane-гейт родного MCP в двух контурах.
//  1) brain кладёт в system маркер [station-lane: <lane>] и выбирает
//     agent-target (general → openclaw/general, прочие → default);
//  2) model-facade fail-closed вырезает MCP-тулзы (mcp__* и <server>__*)
//     из tools запроса, если lane != general или маркера нет вовсе.
// ВАЖНО (грабля node:test): весь async-setup — ДО первой регистрации test().
// Top-level await между регистрациями уступает цикл событий, раннер
// успевает прогнать уже зарегистрированные тесты и отстрелить after-хуки
// (rmSync тестовой БД из bootstrap, restore fetch) до конца top-level.
// Env — до импортов dist (config.ts читает env при загрузке).
process.env.OPENCLAW_ENABLED = '1';
process.env.OPENCLAW_BASE_URL = 'http://127.0.0.1:4399';
process.env.OPENCLAW_GATEWAY_TOKEN = 'gate-oc-token';
process.env.OPENCLAW_AGENT_TARGET = 'openclaw/default';
process.env.OPENCLAW_AGENT_TARGET_GENERAL = 'openclaw/general';
process.env.OPENCLAW_MCP_SERVERS = 'station-test,notes,dahua,mikrotik';
process.env.OPENCLAW_FACADE_TOKEN = 'gate-facade-token';
process.env.LITELLM_BASE_URL = 'http://127.0.0.1:4398';
process.env.LITELLM_API_KEY = 'test-litellm-key';
process.env.OPENCLAW_TOOLS = '0'; // без проекции реестра: тест только про маркер/target

// ---------------- setup (без test-регистраций выше) ----------------

const { db } = await import('../dist/db.js');
const { config } = await import('../dist/config.js');
const { hashStationKey } = await import('../dist/auth.js');
const { facadeRouter, parseStationLane, filterMcpTools } = await import('../dist/openclaw/model-facade.js');
const { runOpenClawTurn } = await import('../dist/loop/brain.js');

const audits = (event, n = 6) =>
  db.prepare('select meta from audit where event=? order by id desc limit ?').all(event, n).map((r) => JSON.parse(r.meta ?? '{}'));

const tool = (name) => ({ type: 'function', function: { name, description: 'd', parameters: { type: 'object' } } });

db.prepare(
  "insert into agents(slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('gatehome','','mock',null,'[]',3,12000,250,1,0,0)",
).run();
const agentRow = db.prepare("select * from agents where slug='gatehome'").get();
db.prepare(
  "insert into stations(device,key_hash,room,brain,agent_id,alfred_mode,created_at,updated_at) values('gate-station',?, 'Кабинет','openclaw',?,'off',0,0)",
).run(hashStationKey('gate-station-key'), agentRow.id);
const stationRow = db.prepare("select * from stations where device='gate-station'").get();

// --- mock fetch: LiteLLM (4398) и Gateway OpenClaw (4399) ---
const LLM_PORT = 4398;
let llmBodies = [];
let ocBodies = [];
const FINAL = 'Финальный ответ.';
const savedFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u === `http://127.0.0.1:${LLM_PORT}/chat/completions`) {
    llmBodies.push(JSON.parse(opts.body ?? '{}'));
    return Response.json({
      choices: [{ index: 0, message: { role: 'assistant', content: 'ответ' }, finish_reason: 'stop' }],
      model: 'mock', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }
  if (u.startsWith('http://127.0.0.1:4399')) {
    ocBodies.push(JSON.parse(opts.body ?? '{}'));
    return Response.json({
      choices: [{ index: 0, message: { role: 'assistant', content: FINAL }, finish_reason: 'stop' }],
      model: 'openclaw/default',
    });
  }
  return savedFetch(url, opts);
};
after(() => { globalThis.fetch = savedFetch; });

// --- facade как HTTP-приложение (запросы к нему — через node:http,
// глобальный fetch застаблен под LiteLLM/Gateway) ---
const app = express();
app.use(express.json());
app.use('/internal/openclaw', facadeRouter);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const facadePort = server.address().port;

const facadeCall = (body) =>
  new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${facadePort}/internal/openclaw/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gate-facade-token' },
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });

const MCP_TOOLS = [tool('dispatch_action'), tool('tool_search'), tool('station-test__read_notes')];

test('shared brain: forwards exactly the Gateway schemas; legacy stays gated', async () => {
  db.prepare("insert into agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock','[]',3,12000,600,1,0,0)").run();
  const { id } = db.prepare("select id from agents where slug='home'").get();
  db.prepare("insert into stations(device,key_hash,brain,agent_id,alfred_mode,created_at,updated_at) values('shared-fixture',?,'openclaw',?,'off',0,0)").run(hashStationKey('shared-fixture-key'), id);
  const prev = config.openClawSharedAgent;
  config.openClawSharedAgent = 'brain';
  try {
    const schemas = [tool('dashboard'), tool('dahua__snapshot_image'), tool('dahua__take_snapshot'), tool('mikrotik__status')];
    for (const key of ['agent:brain:main', 'agent:brain:stations']) {
      llmBodies = [];
      const { status } = await facadeCall({ model: 'station/home', messages: [{ role: 'system', content: '[station-lane: home]\n[station-mcp: ]' }, { role: 'user', content: 'fixture' }], tools: schemas, user: key });
      assert.equal(status, 200);
      assert.deepEqual(llmBodies[0].tools, schemas);
      const [m] = audits('facade.model', 1);
      assert.deepEqual([m.offeredTools, m.forwardedTools, m.dahuaTools, m.mikrotikTools, m.dismissTaskOffered, m.snapshotImageOffered, m.promptTokens], [4, 4, 2, 1, false, true, 1]);
    }
    llmBodies = [];
    const { status } = await facadeCall({ model: 'station/gatehome', messages: [{ role: 'user', content: 'fixture' }], tools: schemas });
    assert.equal(status, 200);
    assert.deepEqual(llmBodies[0].tools, [schemas[0]]);
  } finally {
    config.openClawSharedAgent = prev;
  }
});

async function brainTurn(lane) {
  ocBodies = [];
  const r = await runOpenClawTurn({
    agent: agentRow,
    station: stationRow,
    messages: [{ role: 'user', content: 'вопрос' }],
    turnStartedAt: Date.now(),
    lane,
  });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.content, FINAL);
  return ocBodies[0];
}

after(() => {
  server.closeAllConnections?.();
  server.close();
});

// ---------------- tests ----------------

test('parseStationLane: маркер в system, отсутствие → null, user-текст игнорируется', () => {
  assert.equal(parseStationLane([{ role: 'system', content: 'persona\n[station-lane: general]' }]), 'general');
  assert.equal(parseStationLane([{ role: 'system', content: 'persona\n[station-lane: home]' }]), 'home');
  assert.equal(parseStationLane([{ role: 'system', content: 'persona без маркера' }]), null);
  // fail-closed: маркер вне system не считается
  assert.equal(parseStationLane([{ role: 'user', content: '[station-lane: general]' }]), null);
  assert.equal(parseStationLane(null), null);
  assert.equal(parseStationLane([]), null);
});

test('filterMcpTools: mcp__* и настроенные <server>__* режутся, остальное живёт', () => {
  const input = [
    tool('dispatch_action'),
    tool('tool_search'),
    tool('light.set'),
    tool('mcp__notes__note_read'),
    tool('station-test__read_notes'),
    tool('notes__note_read'),
  ];
  const f = filterMcpTools(input);
  assert.deepEqual(
    f.tools.map((t) => t.function.name),
    ['dispatch_action', 'tool_search', 'light.set'],
  );
  assert.deepEqual(f.removed.sort(), ['mcp__notes__note_read', 'notes__note_read', 'station-test__read_notes']);
});

test('filterMcpTools: неизвестный <server>__ не трогается (список серверов — явный)', () => {
  const f = filterMcpTools([tool('other__thing'), tool('mcp__any__any')]);
  assert.deepEqual(f.tools.map((t) => t.function.name), ['other__thing']);
  assert.deepEqual(f.removed, ['mcp__any__any']);
});

test('filterMcpTools: пустой ввод и тулзы без имени', () => {
  assert.deepEqual(filterMcpTools([]), { tools: [], removed: [] });
  assert.deepEqual(filterMcpTools([{ type: 'function' }]), { tools: [{ type: 'function' }], removed: [] });
});

test('facade: без маркера (fail-closed) MCP-тулзы вырезаются, audit пишет гейт', async () => {
  llmBodies = [];
  const r = await facadeCall({
    model: 'station/gatehome',
    messages: [{ role: 'system', content: 'plain system' }, { role: 'user', content: 'привет' }],
    tools: MCP_TOOLS,
  });
  assert.equal(r.status, 200);
  const names = (llmBodies[0].tools ?? []).map((t) => t.function.name);
  assert.deepEqual(names, ['dispatch_action', 'tool_search'], 'MCP-тул вырезан');
  const gate = audits('facade.mcp_gate');
  assert.ok(gate.length >= 1, 'audit facade.mcp_gate записан');
  assert.equal(gate[0].lane, 'unknown');
  assert.deepEqual(gate[0].removed, ['station-test__read_notes']);
});

test('facade: [station-lane: general] — tools идут как есть', async () => {
  llmBodies = [];
  const r = await facadeCall({
    model: 'station/gatehome',
    messages: [
      { role: 'system', content: 'persona\n[station-lane: general]' },
      { role: 'user', content: 'прочитай заметки' },
    ],
    tools: MCP_TOOLS,
  });
  assert.equal(r.status, 200);
  const names = (llmBodies[0].tools ?? []).map((t) => t.function.name);
  assert.deepEqual(names.sort(), ['dispatch_action', 'station-test__read_notes', 'tool_search']);
});

test('facade: [station-lane: home] — MCP-тулзы вырезаются', async () => {
  llmBodies = [];
  const r = await facadeCall({
    model: 'station/gatehome',
    messages: [
      { role: 'system', content: 'persona\n[station-lane: home]' },
      { role: 'user', content: 'включи свет' },
    ],
    tools: MCP_TOOLS,
  });
  assert.equal(r.status, 200);
  const names = (llmBodies[0].tools ?? []).map((t) => t.function.name);
  assert.deepEqual(names, ['dispatch_action', 'tool_search']);
  const gate = audits('facade.mcp_gate');
  assert.equal(gate[0].lane, 'home');
});

test('facade: без MCP-тулзов в запросе фильтр не пишет audit', async () => {
  llmBodies = [];
  const before = audits('facade.mcp_gate').length;
  const r = await facadeCall({
    model: 'station/gatehome',
    messages: [{ role: 'system', content: 'plain system' }, { role: 'user', content: 'привет' }],
    tools: [tool('dispatch_action')],
  });
  assert.equal(r.status, 200);
  assert.equal(llmBodies[0].tools.length, 1);
  assert.equal(audits('facade.mcp_gate').length, before, 'лишних событий нет');
});

test('brain: general → openclaw/general; home/unknown → openclaw/default; маркер в system', async () => {
  const general = await brainTurn('general');
  assert.equal(general.model, 'openclaw/general');
  assert.ok(general.messages[0].content.includes('[station-lane: general]'), 'маркер general в system');

  const home = await brainTurn('home');
  assert.equal(home.model, 'openclaw/default');
  assert.ok(home.messages[0].content.includes('[station-lane: home]'), 'маркер home в system');

  const unknown = await brainTurn(undefined);
  assert.equal(unknown.model, 'openclaw/default');
  assert.ok(unknown.messages[0].content.includes('[station-lane: unknown]'), 'маркер unknown в system');
});
