import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'station-clarification-'));
process.env.AGENT_SECRETS_DIR = dir;
process.env.AGENT_DB_PATH = join(dir, 'test.db');
process.env.LITELLM_BASE_URL = 'http://mock.invalid/v1';
const { runAgent } = await import('../dist/loop/runner.js');
const { db, setSession, getSession } = await import('../dist/db.js');
const agent = { id: 1, slug: 'home', system_prompt: '', model: 'mock', fallback_model: null,
  tools_enabled: '["builtin__smart_home"]', max_rounds: 4, budget_ms: 10000, max_tokens: 100, memory_turns: 1 };

test('a stale saved clarification cannot replay a removed smart-home tool', async () => {
  const realFetch = globalThis.fetch;
  const pending = { action: 'off', target: 'свет', candidates: [
    { id: 'a', isGroup: false, name: 'Свет', roomName: 'Кабинет' },
    { id: 'b', isGroup: false, name: 'Свет', roomName: 'Спальня' },
  ], expiresAt: Date.now() + 60000 };
  globalThis.fetch = async (url) => {
    assert.match(String(url), /^http:\/\/mock\.invalid\//);
    return Response.json({ choices: [{ message: { content: 'Уточни вопрос.' } }] });
  };
  const run = content => runAgent({ agent, station: null, sessionKey: 'clarify', messages: [{ role: 'user', content }] });
  try {
    for (const [text, expiresAt] of [['в кабинете', Date.now() + 60_000], ['выключи пано', Date.now() + 60000], ['в кабинете', Date.now() - 1]]) {
      setSession('clarify', { lastAgent: agent.id, pendingClarification: { ...pending, expiresAt } });
      await run(text);
      assert.equal(getSession('clarify').pendingClarification, undefined);
    }
  } finally {
    globalThis.fetch = realFetch;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
