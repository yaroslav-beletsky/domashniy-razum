import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ЭТАП 2 lanes-mcp: MCP_ENABLED=0 — глобальный kill switch. File mode
// задан (файл существует и валиден), но выключен: init не стартует,
// проекция "off", reload отказывает, реестр агента без MCP, admin-вид
// показывает mcp_enabled:false. Конфиг — до импортов dist.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-owner-off-'));
process.env.MCP_ENABLED = '0';
process.env.MCP_SERVERS_FILE = path.join(dir, 'mcp-servers.yaml');
fs.writeFileSync(
  path.join(dir, 'mcp-servers.yaml'),
  'version: 1\nservers:\n  - { slug: notes, transport: http, url: "http://127.0.0.1:19661/mcp", enabled: true }\n',
);

const { db } = await import('../dist/db.js');
const { initOwnerMcp, ownerMcpSnapshot, reloadOwnerConfig, ownerMcpView } = await import('../dist/mcp/owner-registry.js');
const { registrySnapshot } = await import('../dist/tools/registry.js');

db.prepare(
  "insert into agents(slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock',null,'[\"*\"]',3,12000,250,1,0,0)",
).run();
const agent = db.prepare("select * from agents where slug='home'").get();

test('kill switch MCP_ENABLED=0: file mode не поднимается, проекция пуста', async () => {
  assert.equal(initOwnerMcp(), false, 'init — no-op');
  const snap = ownerMcpSnapshot();
  assert.equal(snap.version, 'off');
  assert.deepEqual(snap.tools, []);
  const r = await reloadOwnerConfig();
  assert.equal(r.applied, false, 'reload отказывает');
  assert.equal(r.errors[0], 'file mode off');
  // реестр агента: даже с opts.mcp (lane general) — прежнее поведение
  const reg = registrySnapshot(agent, { mcp: true });
  assert.deepEqual(reg, { version: 'no-lights', tools: [] }, 'без привязок света — прежний no-lights');
  assert.deepEqual(ownerMcpView(), { mcp_enabled: false, file_mode: false });
});
