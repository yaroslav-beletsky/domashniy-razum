import test, { afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import express from 'express';

// ЭТАП 2 lanes-mcp: файловый режим MCP — owner-config (валидация), hot reload
// c last-known-good, лимиты/дедуп проекции, контракт исполнения, lane-gate
// (MCP только из lane general), admin 409 в file mode. Конфиг — до импортов
// dist (config.ts читает env при загрузке). MCP_MAX_TOOLS=3 — чтобы проверить
// глобальный лимит; stdio allowlist — для валидации image.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-owner-'));
const cfgFile = path.join(dir, 'mcp-servers.yaml');
process.env.MCP_SERVERS_FILE = cfgFile;
process.env.MCP_MAX_TOOLS = '3';
process.env.MCP_STDIO_ALLOW = 'mcp-memory:local';
process.env.AGENT_ADMIN_TOKEN = 'test-admin-token-123';
process.env.ALFRED_CONFIRMED_BINDINGS_FILE = path.join(dir, 'bindings.json');
fs.writeFileSync(path.join(dir, 'bindings.json'), '[]');
// brain lane-тест (runOpenClawTurn напрямую): mock OpenClaw-гейтвея.
process.env.OPENCLAW_ENABLED = '1';
process.env.OPENCLAW_BASE_URL = 'http://127.0.0.1:4397';
process.env.OPENCLAW_GATEWAY_TOKEN = 'test-oc-token';
process.env.PERSONA_FILE = path.resolve('config/persona.home.yaml');

const { db } = await import('../dist/db.js');
const { setSecret } = await import('../dist/secrets.js');
const { parseOwnerConfig, resolveOwnerEnv, ownerDefHash } = await import('../dist/mcp/owner-config.js');
const {
  _setOwnerMcpDepsForTests,
  _resetOwnerMcpForTests,
  reloadOwnerConfig,
  ownerMcpSnapshot,
  ownerMcpView,
  executeOwnerMcpTool,
} = await import('../dist/mcp/owner-registry.js');
const { registrySnapshot } = await import('../dist/tools/registry.js');
const { runOpenClawTurn } = await import('../dist/loop/brain.js');
const { adminRouter } = await import('../dist/routes/admin.js');
const { hashStationKey } = await import('../dist/auth.js');

setSecret('MCP_NOTES_TOKEN', 'test-secret-notes-value');
setSecret('MCP_MEMORY_PATH', '/data/memory.json');

// --- mock deps (шов вместо SDK-транспорта) ---
let listCalls = 0;
let callCalls = [];
let behavior = 'ok'; // ok | isError | timeout | connect | throw
let serverTools = { notes: [], memory: [] };
_setOwnerMcpDepsForTests({
  listTools: async (def) => {
    listCalls++;
    if (behavior === 'throw') throw new Error('mock list failure');
    return serverTools[def.slug] ?? [];
  },
  callTool: async (def, env, tool, args, timeoutMs) => {
    // opId обязан существовать в audit ДО upstream-вызова (§3.5)
    const startedRow = db
      .prepare("select meta from audit where event='tools.call' order by id desc limit 1")
      .get();
    callCalls.push({ slug: def.slug, env, tool, args, timeoutMs, startedMeta: startedRow?.meta ?? null });
    if (behavior === 'timeout') return { kind: 'timeout' };
    if (behavior === 'connect') return { kind: 'connect' };
    if (behavior === 'isError') return { kind: 'ok', isError: true, text: 'server-side error' };
    return { kind: 'ok', isError: false, text: 'upstream result text' };
  },
});

const writeCfg = (s) => fs.writeFileSync(cfgFile, s);
const audits = (event, n = 8) =>
  db.prepare('select * from audit where event=? order by id desc limit ?').all(event, n).map((r) => ({
    ...r, meta: r.meta ? JSON.parse(r.meta) : {},
  }));

const GOOD = (notesEnabled = true, extra = '') => `
version: 1
servers:
  - slug: notes
    transport: http
    url: http://127.0.0.1:19661/mcp
    enabled: ${notesEnabled}
    env:
      Authorization: $MCP_NOTES_TOKEN
  - slug: memory
    transport: stdio
    image: mcp-memory:local
    args: ["--mode", "ro"]
    env:
      MEMORY_PATH: /data/memory.json
${extra}`;

const TOOLS = [
  { tool: 'note_read', description: 'прочитать заметку', schema: { type: 'object', properties: { id: { type: 'string' } } }, readOnly: true },
  { tool: 'note_write', description: 'записать заметку', schema: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } } }, readOnly: false },
];

afterEach(() => {
  behavior = 'ok';
  callCalls = [];
});

// ---------------- owner-config: валидация ----------------

test('owner-config: валидный минимум — defaults, $REF, hash', () => {
  const raw = GOOD();
  const p = parseOwnerConfig(raw, { stdioAllow: ['mcp-memory:local'], secretLookup: (n) => (n === 'MCP_NOTES_TOKEN' ? 'x' : undefined) });
  assert.ok(p.ok, JSON.stringify(p.errors));
  const notes = p.config.servers.find((s) => s.slug === 'notes');
  const memory = p.config.servers.find((s) => s.slug === 'memory');
  assert.equal(notes.enabled, true);
  assert.equal(memory.enabled, false, 'enabled по умолчанию false (opt-in)');
  assert.equal(notes.timeoutMs, 2500, 'defaults.timeout_ms');
  assert.equal(notes.maxTools, 20, 'defaults.max_tools');
  assert.equal(notes.env.Authorization, '$MCP_NOTES_TOKEN');
  // $REF раскрывается через secret store; литерал — как есть
  const env = resolveOwnerEnv(notes, (n) => (n === 'MCP_NOTES_TOKEN' ? 'SECRET' : undefined));
  assert.equal(env.Authorization, 'SECRET');
  assert.equal(resolveOwnerEnv(memory, () => undefined).MEMORY_PATH, '/data/memory.json');
  // переформатирование того же смысла — тот же hash (no-op на reload)
  const p2 = parseOwnerConfig(
    `version: 1\nservers:\n  - { slug: notes, transport: http, url: "http://127.0.0.1:19661/mcp", enabled: true, env: { Authorization: "$MCP_NOTES_TOKEN" } }\n  - { slug: memory, transport: stdio, image: mcp-memory:local, args: ["--mode", "ro"], env: { MEMORY_PATH: /data/memory.json } }\n`,
    { stdioAllow: ['mcp-memory:local'] },
  );
  assert.ok(p2.ok);
  assert.equal(p2.config.hash, p.config.hash, 'hash не зависит от форматирования');
});

test('owner-config: включение/выключение не меняет def-hash (кэш не рвётся)', () => {
  const a = parseOwnerConfig(GOOD(true), { stdioAllow: ['mcp-memory:local'] });
  const b = parseOwnerConfig(GOOD(false), { stdioAllow: ['mcp-memory:local'] });
  assert.ok(a.ok && b.ok);
  assert.equal(ownerDefHash(b.config.servers.find((s) => s.slug === 'notes')), ownerDefHash(a.config.servers.find((s) => s.slug === 'notes')));
  const changed = parseOwnerConfig(
    `version: 1\nservers:\n  - { slug: notes, transport: http, url: "http://127.0.0.1:19661/mcp", enabled: true, timeout_ms: 5000 }\n  - { slug: memory, transport: stdio, image: mcp-memory:local, args: ["--mode", "ro"], env: { MEMORY_PATH: /data/memory.json } }\n`,
    { stdioAllow: ['mcp-memory:local'] },
  );
  assert.ok(changed.ok);
  assert.notEqual(ownerDefHash(changed.config.servers.find((s) => s.slug === 'notes')), ownerDefHash(a.config.servers.find((s) => s.slug === 'notes')));
});

test('owner-config: секрет не входит в hash конфига', () => {
  const p1 = parseOwnerConfig(GOOD(), { stdioAllow: ['mcp-memory:local'], secretLookup: () => 'value-one' });
  const p2 = parseOwnerConfig(GOOD(), { stdioAllow: ['mcp-memory:local'], secretLookup: () => 'value-two' });
  assert.ok(p1.ok && p2.ok);
  assert.equal(p1.config.hash, p2.config.hash);
});

test('owner-config: невалидные кандидаты отклоняются целиком', () => {
  const bad = [
    ['yaml-синтаксис', 'version: 1\nservers: ['],
    ['версия', 'version: 2\nservers: []'],
    ['неизвестное поле корня', 'version: 1\nfoo: bar\nservers: []'],
    ['url с query', 'version: 1\nservers:\n  - slug: a\n    transport: http\n    url: http://x/mcp?token=1\n    enabled: true\n'],
    ['url с userinfo', 'version: 1\nservers:\n  - slug: a\n    transport: http\n    url: http://user:pw@x/mcp\n    enabled: true\n'],
    ['http без url', 'version: 1\nservers:\n  - slug: a\n    transport: http\n    enabled: true\n'],
    ['stdio без image', 'version: 1\nservers:\n  - slug: a\n    transport: stdio\n    enabled: true\n'],
    ['stdio image вне allowlist', 'version: 1\nservers:\n  - slug: a\n    transport: stdio\n    image: other:latest\n    enabled: true\n'],
    ['stdio с url', 'version: 1\nservers:\n  - slug: a\n    transport: stdio\n    image: mcp-memory:local\n    url: http://x\n    enabled: true\n'],
    ['дубликат slug', 'version: 1\nservers:\n  - { slug: a, transport: http, url: http://x/mcp, enabled: true }\n  - { slug: a, transport: http, url: http://y/mcp, enabled: true }\n'],
    ['плохой transport', 'version: 1\nservers:\n  - { slug: a, transport: grpc, url: http://x/mcp, enabled: true }\n'],
    ['плохой slug', 'version: 1\nservers:\n  - { slug: "A__B", transport: http, url: http://x/mcp, enabled: true }\n'],
    ['$REF отсутствует', 'version: 1\nservers:\n  - { slug: a, transport: http, url: http://x/mcp, enabled: true, env: { Authorization: "$NOPE" } }\n'],
    ['env с переводом строки', 'version: 1\nservers:\n  - { slug: a, transport: http, url: http://x/mcp, enabled: true, env: { Authorization: "a\\nb" } }\n'],
    ['args не строки', 'version: 1\nservers:\n  - { slug: a, transport: stdio, image: mcp-memory:local, args: [1, 2] }\n'],
    ['неизвестное поле сервера', 'version: 1\nservers:\n  - { slug: a, transport: http, url: http://x/mcp, enabled: true, evil: 1 }\n'],
  ];
  for (const [name, raw] of bad) {
    const p = parseOwnerConfig(raw, { stdioAllow: ['mcp-memory:local'], secretLookup: (n) => (n === 'MCP_NOTES_TOKEN' ? 'x' : undefined) });
    assert.equal(p.ok, false, `должен быть отклонён: ${name}`);
    assert.ok(p.errors.length > 0, `ошибки описаны: ${name}`);
  }
});

// ---------------- hot reload / last-known-good ----------------

test('reload: валидный файл → серверы/tools; disabled не листится', async () => {
  serverTools = { notes: TOOLS, memory: [] };
  writeCfg(GOOD());
  const r = await reloadOwnerConfig();
  assert.deepEqual(r, { applied: true });
  assert.equal(listCalls, 1, 'только включённый notes');
  const snap = ownerMcpSnapshot();
  assert.equal(snap.version !== 'empty', true);
  assert.deepEqual(snap.tools.map((t) => t.name).sort(), ['mcp__notes__note_read', 'mcp__notes__note_write']);
  assert.ok(audits('mcp.config_applied').length >= 1);
  // side_effect: readOnlyHint===true → read; отсутствие → write (fail-closed)
  const read = snap.tools.find((t) => t.name === 'mcp__notes__note_read');
  const write = snap.tools.find((t) => t.name === 'mcp__notes__note_write');
  assert.equal(read.side_effect, 'read');
  assert.equal(write.side_effect, 'write');
  assert.equal(write.executor, 'mcp');
  assert.equal(read.timeout_ms, 2500);
});

test('reload: битый файл → last-known-good, tools живы, audit', async () => {
  const before = ownerMcpSnapshot().version;
  writeCfg('version: 1\nservers: [');
  const r = await reloadOwnerConfig();
  assert.equal(r.applied, false);
  assert.equal(ownerMcpSnapshot().version, before, 'LKG');
  assert.equal(ownerMcpSnapshot().tools.length, 2);
  const inv = audits('mcp.config_invalid');
  assert.equal(inv.length >= 1, true);
  assert.equal(inv[0].meta.kept, ownerMcpView().version, 'audit несёт hash сохранённого конфига');
  assert.equal(listCalls, 1, 'повторного листинга нет');
});

test('reload: файл удалён → last-known-good', async () => {
  writeCfg(GOOD());
  await reloadOwnerConfig();
  const before = ownerMcpSnapshot().version;
  fs.unlinkSync(cfgFile);
  const r = await reloadOwnerConfig();
  assert.equal(r.applied, false);
  assert.equal(ownerMcpSnapshot().version, before);
  assert.equal(ownerMcpSnapshot().tools.length, 2);
  writeCfg(GOOD()); // восстановить для следующих тестов
  await reloadOwnerConfig();
});

test('reload: идентичный конфиг — no-op без листинга', async () => {
  const before = ownerMcpSnapshot().version;
  const r = await reloadOwnerConfig();
  assert.equal(r.applied, true);
  assert.equal(ownerMcpSnapshot().version, before);
  assert.equal(listCalls, 1, 'listTools не вызывался повторно');
});

test('reload: выключение сервера мгновенно убирает инструменты; включение возвращает без листинга', async () => {
  writeCfg(GOOD(false)); // notes выключен
  await reloadOwnerConfig();
  assert.equal(ownerMcpSnapshot().tools.length, 0, 'выключен — tools исчезли сразу');
  const r1 = audits('mcp.config_applied')[0];
  assert.deepEqual(r1.meta.servers.map((s) => s.enabled), [false, false]);
  writeCfg(GOOD(true));
  await reloadOwnerConfig();
  assert.equal(listCalls, 1, 'def не менялся — кэш tools сохранён, листинга нет');
  assert.deepEqual(
    ownerMcpSnapshot().tools.map((t) => t.name).sort(),
    ['mcp__notes__note_read', 'mcp__notes__note_write'],
  );
});

test('reload: удаление сервера из файла убирает его инструменты', async () => {
  writeCfg('version: 1\nservers:\n  - { slug: memory, transport: stdio, image: mcp-memory:local, enabled: false }\n');
  await reloadOwnerConfig();
  assert.equal(ownerMcpSnapshot().tools.length, 0);
  writeCfg(GOOD());
  await reloadOwnerConfig();
  assert.equal(ownerMcpSnapshot().tools.length, 2);
});

test('reload: изменение определения (timeout) → повторный листинг; сбой листинга не роняет другие серверы', async () => {
  writeCfg(
    `version: 1\nservers:\n  - { slug: notes, transport: http, url: "http://127.0.0.1:19661/mcp", enabled: true, timeout_ms: 5000 }\n  - { slug: memory, transport: stdio, image: mcp-memory:local, args: ["--mode", "ro"], env: { MEMORY_PATH: /data/memory.json } }\n`,
  );
  await reloadOwnerConfig();
  assert.equal(listCalls, 3, 'новый def — новое соединение/листинг (после восстановления в предыдущем тесте)');
  assert.equal(ownerMcpSnapshot().tools.length, 2);
  assert.equal(ownerMcpSnapshot().tools[0].timeout_ms, 5000);
  // сбой листинга НЕВОЗМОЖЕН для notes (def и кэш не менялись), но новый
  // сервер с ошибкой не отбирает tools остальных и не ломает snapshot
  behavior = 'throw';
  writeCfg(
    `version: 1\nservers:\n  - { slug: notes, transport: http, url: "http://127.0.0.1:19661/mcp", enabled: true, timeout_ms: 5000 }\n  - { slug: memory, transport: stdio, image: mcp-memory:local, args: ["--mode", "ro"], env: { MEMORY_PATH: /data/memory.json } }\n  - { slug: broken, transport: http, url: "http://127.0.0.1:19663/mcp", enabled: true }\n`,
  );
  await reloadOwnerConfig();
  behavior = 'ok';
  assert.equal(ownerMcpSnapshot().tools.length, 2, 'tools notes сохранены');
  assert.equal(audits('mcp.refresh_error').length >= 1, true);
  const view = ownerMcpView();
  assert.equal(view.servers.find((s) => s.slug === 'broken').status, 'unavailable');
  writeCfg(GOOD());
  await reloadOwnerConfig();
});

// ---------------- лимиты и дедуп ----------------

test('проекция: per-server max_tools, глобальный лимит, omitted, дедуп внутри сервера', async () => {
  serverTools = {
    notes: [
      { tool: 'n1', description: 'один', schema: { type: 'object' }, readOnly: true },
      { tool: 'n2', description: 'два', schema: { type: 'object' }, readOnly: true },
      { tool: 'n3', description: 'три', schema: { type: 'object' }, readOnly: true },
      { tool: 'n3', description: 'дубль имени от сервера', schema: { type: 'object' }, readOnly: true },
    ],
    memory: [
      { tool: 'm1', description: 'м', schema: { type: 'object' }, readOnly: true },
      { tool: 'm2', description: 'м2', schema: { type: 'object' }, readOnly: true },
    ],
  };
  writeCfg(`version: 1
servers:
  - { slug: notes, transport: http, url: "http://127.0.0.1:19661/mcp", enabled: true, max_tools: 4 }
  - { slug: memory, transport: http, url: "http://127.0.0.1:19662/mcp", enabled: true, max_tools: 2 }
`);
  await reloadOwnerConfig();
  const snap = ownerMcpSnapshot();
  // notes: 4 объявления (дубль n3) — per-server лимит 4 их не режет, дедуп
  // отбрасывает дубль имени; memory: 2 → уникальных 5, глобальный
  // MCP_MAX_TOOLS=3 → 3 инструмента, остальные omitted
  assert.equal(snap.tools.length, 3, 'глобальный лимит MCP_MAX_TOOLS');
  assert.equal(new Set(snap.tools.map((t) => t.name)).size, 3, 'дедуп имён');
  assert.ok(snap.omitted.length >= 2, `omitted описан: ${snap.omitted.join(',')}`);
  assert.ok(snap.omitted.includes('mcp__notes__n3'), 'дубль n3 отброшен в omitted');
  serverTools = { notes: TOOLS, memory: [] };
  writeCfg(GOOD());
  await reloadOwnerConfig();
});

// ---------------- контракт исполнения ----------------

const ctxBase = () => ({
  station: { id: 1 },
  agent: { id: 2 },
  mutations: 'allow',
  remainingMs: () => 60000,
  turnId: 'test-turn-1',
});

test('контракт: write ok → executed + mutated + opId до вызова; ровно один upstream', async () => {
  const snap = ownerMcpSnapshot();
  const write = snap.tools.find((t) => t.name === 'mcp__notes__note_write');
  const res = await executeOwnerMcpTool(write, { id: 'a', text: 'b' }, ctxBase());
  assert.equal(res.outcome, 'executed');
  assert.equal(res.mutated, true);
  assert.match(res.operationId, /^[0-9a-f-]{36}$/);
  assert.equal(callCalls.length, 1, 'ровно один upstream-вызов');
  // opId/started записаны в audit ДО upstream-вызова
  const started = JSON.parse(callCalls[0].startedMeta ?? '{}');
  assert.equal(started.started, true);
  assert.equal(started.op_id, res.operationId);
  assert.equal(started.outcome, undefined, 'строка started ещё без исхода');
  // env сервера доходит раскрытым ($REF из secret store)
  assert.equal(callCalls[0].env.Authorization, 'test-secret-notes-value');
  // одна мутация за ход: счётчик brain по side_effect — дескриптор write
  assert.equal(write.side_effect, 'write');
});

test('контракт: read ok → executed без mutated/opId', async () => {
  const read = ownerMcpSnapshot().tools.find((t) => t.name === 'mcp__notes__note_read');
  const res = await executeOwnerMcpTool(read, { id: 'a' }, ctxBase());
  assert.equal(res.outcome, 'executed');
  assert.equal(res.mutated, false, 'чтение не мутирует');
  assert.equal(res.operationId, undefined);
  assert.equal(callCalls.length, 1);
});

test('контракт: isError → rejected', async () => {
  behavior = 'isError';
  const write = ownerMcpSnapshot().tools.find((t) => t.name === 'mcp__notes__note_write');
  const res = await executeOwnerMcpTool(write, {}, ctxBase());
  assert.equal(res.outcome, 'rejected');
  assert.equal(res.mutated, undefined);
  assert.equal(callCalls.length, 1);
});

test('контракт: connect-сбой → unavailable, мутации нет, без повтора', async () => {
  behavior = 'connect';
  const write = ownerMcpSnapshot().tools.find((t) => t.name === 'mcp__notes__note_write');
  const res = await executeOwnerMcpTool(write, {}, ctxBase());
  assert.equal(res.outcome, 'unavailable');
  assert.equal(res.mutated, undefined);
  assert.equal(callCalls.length, 1, 'запрос не уходил — но вызова тоже один');
});

test('контракт: таймаут write → unconfirmed + mutated; read → unavailable', async () => {
  behavior = 'timeout';
  const write = ownerMcpSnapshot().tools.find((t) => t.name === 'mcp__notes__note_write');
  const rw = await executeOwnerMcpTool(write, {}, ctxBase());
  assert.equal(rw.outcome, 'unconfirmed');
  assert.equal(rw.mutated, true, 'исход неизвестен — считаем мутировавшим');
  assert.match(rw.operationId, /^[0-9a-f-]{36}$/);
  const read = ownerMcpSnapshot().tools.find((t) => t.name === 'mcp__notes__note_read');
  const rr = await executeOwnerMcpTool(read, {}, ctxBase());
  assert.equal(rr.outcome, 'unavailable');
  assert.equal(rr.mutated, undefined);
  assert.equal(callCalls.length, 2, 'по одному вызову на инструмент, без retry');
});

test('контракт: dry_run (mutations:block) → rejected ДО upstream', async () => {
  const write = ownerMcpSnapshot().tools.find((t) => t.name === 'mcp__notes__note_write');
  const res = await executeOwnerMcpTool(write, {}, { ...ctxBase(), mutations: 'block' });
  assert.equal(res.outcome, 'rejected');
  assert.equal(callCalls.length, 0, 'upstream не вызывался');
  assert.equal(audits('tools.call')[0].meta.outcome, 'blocked');
});

test('контракт: бюджет = min(сервер, остаток хода); сервер выключен → rejected', async () => {
  const write = ownerMcpSnapshot().tools.find((t) => t.name === 'mcp__notes__note_write');
  await executeOwnerMcpTool(write, {}, { ...ctxBase(), remainingMs: () => 100 });
  assert.equal(callCalls[0].timeoutMs, 100, 'остаток хода меньше таймаута сервера');
  await executeOwnerMcpTool(write, {}, { ...ctxBase(), remainingMs: () => 60000 });
  assert.equal(callCalls[1].timeoutMs, 2500, 'таймаут сервера меньше остатка');
  // сервер выключен на ходу (stale дескриптор) — honest reject
  writeCfg(GOOD(false));
  await reloadOwnerConfig();
  const res = await executeOwnerMcpTool(write, {}, ctxBase());
  assert.equal(res.outcome, 'rejected');
  assert.equal(callCalls.length, 2, 'upstream не вызывался');
  writeCfg(GOOD());
  await reloadOwnerConfig();
});

test('контракт: args не объект → rejected без вызова', async () => {
  const write = ownerMcpSnapshot().tools.find((t) => t.name === 'mcp__notes__note_write');
  const res = await executeOwnerMcpTool(write, ['not', 'object'], ctxBase());
  assert.equal(res.outcome, 'rejected');
  assert.equal(callCalls.length, 0);
});

test('ротация секрета: reload с тем же конфигом пере-раскрывает $REF', async () => {
  const write = ownerMcpSnapshot().tools.find((t) => t.name === 'mcp__notes__note_write');
  await executeOwnerMcpTool(write, {}, ctxBase());
  assert.equal(callCalls[0].env.Authorization, 'test-secret-notes-value');
  setSecret('MCP_NOTES_TOKEN', 'rotated-notes-value');
  await reloadOwnerConfig();
  await executeOwnerMcpTool(write, {}, ctxBase());
  assert.equal(callCalls[1].env.Authorization, 'rotated-notes-value', 'новое значение секрета дошло до вызова');
  setSecret('MCP_NOTES_TOKEN', 'test-secret-notes-value');
  await reloadOwnerConfig();
});

// ---------------- lane-gate и каталог агента ----------------

db.prepare(
  "insert into agents(slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock',null,?,3,12000,250,1,0,0)",
).run(JSON.stringify(['*']));
const agentAll = db.prepare("select * from agents where slug='home'").get();
db.prepare(
  "insert into agents(slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('scoped','','mock',null,?,3,12000,250,1,0,0)",
).run(JSON.stringify(['light.set']));
const agentScoped = db.prepare("select * from agents where slug='scoped'").get();

test('registrySnapshot: MCP только при opts.mcp; каталог фильтрует поимённо', () => {
  // без света, с MCP
  const withMcp = registrySnapshot(agentAll, { mcp: true });
  assert.equal(withMcp.tools.length, 2);
  assert.ok(withMcp.tools.every((t) => t.name.startsWith('mcp__')));
  assert.notEqual(withMcp.version, 'no-lights');
  // lane НЕ general → прежнее поведение
  const withoutMcp = registrySnapshot(agentAll, { mcp: false });
  assert.deepEqual(withoutMcp, { version: 'no-lights', tools: [] }, 'старый ответ без изменений');
  // каталог агента без имени MCP-инструмента → MCP не проецируется
  const scoped = registrySnapshot(agentScoped, { mcp: true });
  assert.deepEqual(scoped, { version: 'no-lights', tools: [] });
  // каталог с именем MCP-инструмента → только он
  db.prepare("update agents set tools_enabled=? where slug='scoped'").run(JSON.stringify(['mcp__notes__note_read']));
  const scoped2 = registrySnapshot(db.prepare("select * from agents where slug='scoped'").get(), { mcp: true });
  assert.deepEqual(scoped2.tools.map((t) => t.name), ['mcp__notes__note_read']);
});

test('registrySnapshot: MCP + свет вместе — обе категории, версия стабильна', () => {
  fs.writeFileSync(path.join(dir, 'bindings.json'), JSON.stringify([
    { type: 'light', room: 'кухня', deviceId: 'dev-kitchen' },
  ]));
  const snap = registrySnapshot(agentAll, { mcp: true });
  assert.deepEqual(
    snap.tools.map((t) => t.name),
    ['light.set', 'home.status', 'mcp__notes__note_read', 'mcp__notes__note_write'],
  );
  const noMcp = registrySnapshot(agentAll, { mcp: false });
  assert.deepEqual(noMcp.tools.map((t) => t.name), ['light.set', 'home.status']);
  fs.writeFileSync(path.join(dir, 'bindings.json'), '[]');
});

// ---------------- brain: lane general — единственный с MCP ----------------

const OC_PORT = 4397;
let ocRequests = [];
const FINAL = 'Ответ модели.';
const savedFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  if (String(url).startsWith(`http://127.0.0.1:${OC_PORT}`)) {
    ocRequests.push({ url: String(url), body: JSON.parse(opts.body ?? '{}') });
    return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: FINAL }, finish_reason: 'stop' }], model: 'openclaw/default' });
  }
  return savedFetch(url, opts);
};
after(() => { globalThis.fetch = savedFetch; });

const KEY = 'sk-station-mcp-lanetest-key';
db.prepare('insert or ignore into stations(device,key_hash,room,brain,agent_id,alfred_mode,created_at,updated_at) values(?,?,?,?,?,?,0,0)').run(
  'mcp-lane-test', hashStationKey(KEY), 'Кабинет', 'openclaw', agentAll.id, 'off',
);
const stationRow = db.prepare("select * from stations where device='mcp-lane-test'").get();

async function brainTurn(lane) {
  ocRequests = [];
  const r = await runOpenClawTurn({
    agent: agentAll,
    station: stationRow,
    messages: [{ role: 'user', content: 'запиши заметку купить хлеб' }],
    turnStartedAt: Date.now(),
    lane,
  });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.content, FINAL);
  return ocRequests[0].body;
}

test('brain: lane general → MCP в tools запроса; home/undefined → нет', async () => {
  const general = await brainTurn('general');
  const names = (general.tools ?? []).map((t) => t.function.name);
  assert.deepEqual(names.sort(), ['mcp__notes__note_read', 'mcp__notes__note_write']);
  assert.ok(general.messages[0].content.includes('Инструменты ('), 'общая метка с MCP');
  const home = await brainTurn('home');
  assert.ok(!(home.tools ?? []).some((t) => t.function.name.startsWith('mcp__')), 'home без MCP');
  assert.equal(home.tools, undefined, 'без света и MCP tools не отправляются вовсе');
  const unknown = await brainTurn(undefined);
  assert.equal(unknown.tools, undefined, 'классификатор выключен (lane неизвестен) — fail-closed');
});

// ---------------- admin: file mode read-only + диагностика ----------------

const adminReq = (port, method, p, body) =>
  new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-token-123' },
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.on('error', reject);
    if (body) req.end(JSON.stringify(body));
    else req.end();
  });

test('admin: file mode — мутации /admin/mcp 409, чтение и диагностика живы', async () => {
  const app = express();
  app.use('/admin', express.json(), adminRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const post = await adminReq(port, 'POST', '/admin/mcp', { name: 'x', transport: 'http', url: 'http://127.0.0.1:1/mcp' });
    assert.equal(post.status, 409);
    assert.ok(post.body.error.message.includes('file mode'), 'причина конфликта названа');
    const patch = await adminReq(port, 'PATCH', '/admin/mcp/1', { enabled: false });
    assert.equal(patch.status, 409);
    const del = await adminReq(port, 'DELETE', '/admin/mcp/1');
    assert.equal(del.status, 409);
    const refresh = await adminReq(port, 'POST', '/admin/mcp/1/refresh');
    assert.equal(refresh.status, 409);
    const list = await adminReq(port, 'GET', '/admin/mcp');
    assert.equal(list.status, 200, 'чтение DB-строк не ломается');
    const owner = await adminReq(port, 'GET', '/admin/mcp/owner');
    assert.equal(owner.status, 200);
    assert.equal(owner.body.file_mode, true);
    assert.equal(owner.body.file, cfgFile);
    const notes = owner.body.servers.find((s) => s.slug === 'notes');
    assert.equal(notes.enabled, true);
    assert.deepEqual(notes.tools.sort(), ['mcp__notes__note_read', 'mcp__notes__note_write']);
    assert.equal(JSON.stringify(owner.body).includes('test-secret-notes-value'), false, 'секреты не раскрываются');
  } finally {
    // Node ≥19: globalAgent keep-alive держит сокеты — close() их не дождётся
    server.closeAllConnections?.();
    server.close();
  }
});

test('ownerMcpView: без секретов и env-значений', () => {
  const view = JSON.stringify(ownerMcpView());
  assert.equal(view.includes('test-secret-notes-value'), false);
  assert.equal(view.includes('MCP_NOTES_TOKEN'), false, '$REF-имена тоже не печатаются');
});
