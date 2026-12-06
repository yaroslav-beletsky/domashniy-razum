import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'voice-deadline-'));
process.env.AGENT_DB_PATH = join(dir, 'test.db');
process.env.KEY_PEPPER = 'test-pepper';
process.env.ALERTS_ENABLED = '0';
process.env.LITELLM_BASE_URL = 'http://mock.invalid/v1';
const { runAgent } = await import('../dist/loop/runner.js');
const { db } = await import('../dist/db.js');
const agent = { id: 1, slug: 'test', system_prompt: '', model: 'mock', fallback_model: 'mock-fallback',
  tools_enabled: '[]', max_rounds: 4, budget_ms: 60000, max_tokens: 100, memory_turns: 1 };
test('unresponsive LLM cannot overrun 12s voice ceiling or start fallback after deadline', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Promise(() => {}); };
  try {
    const start = Date.now();
    const result = await runAgent({ agent, station: null, messages: [{ role: 'user', content: 'ping' }] });
    assert.ok(Date.now() - start < 12500);
    assert.equal(calls, 1);
    assert.ok(result.content);
  } finally { globalThis.fetch = realFetch; db.close(); rmSync(dir, { recursive: true, force: true }); }
});
