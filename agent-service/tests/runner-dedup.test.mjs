import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'station-dedup-'));
process.env.AGENT_SECRETS_DIR = dir;
process.env.AGENT_DB_PATH = join(dir, 'test.db');
process.env.LITELLM_BASE_URL = 'http://mock.invalid/v1';
const { runAgent } = await import('../dist/loop/runner.js');
const { db, setSession } = await import('../dist/db.js');
const agent = { id: 1, slug: 'test', system_prompt: '', model: 'mock', fallback_model: null,
  tools_enabled: '["builtin__smart_home"]', max_rounds: 4, budget_ms: 10000, max_tokens: 100, memory_turns: 1 };

test('repeated unsolicited smart-home calls cannot trigger the removed executor', async () => {
  const realFetch = globalThis.fetch;
  let step = 0;
  globalThis.fetch = async (_url, init) => {
    assert.match(String(_url), /^http:\/\/mock\.invalid\//);
    const request = JSON.parse(init.body);
    assert.ok(!request.tools?.some(t => t.function.name === 'builtin__smart_home'));
    step++;
    const message = { content: null, tool_calls: [{ id: `call${step}`, type: 'function',
      function: { name: 'builtin__smart_home', arguments: '{"action":"off","target":"пано"}' } }] };
    return new Response(JSON.stringify({ choices: [{ message }] }));
  };
  try {
    setSession('dedup-test', { seenTools: ['builtin__smart_home:{"action":"resolve","target":"пано"}'] });
    for (let i = 0; i < 2; i++) {
      const result = await runAgent({ agent, station: null, sessionKey: 'dedup-test', messages: [{ role: 'user', content: 'выключи Пано' }] });
      assert.match(result.content, /не подтверждено/);
    }
    assert.ok(step >= 2);
  } finally {
    globalThis.fetch = realFetch;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
