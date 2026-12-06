import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'station-prompt-'));
process.env.AGENT_SECRETS_DIR = dir;
process.env.AGENT_DB_PATH = join(dir, 'test.db');
process.env.LITELLM_BASE_URL = 'http://mock.invalid/v1';
const { db } = await import('../dist/db.js');
const { runAgent } = await import('../dist/loop/runner.js');

test('a fresh agent row reaches messages[0] on every turn without a restart', async () => {
  const realFetch = globalThis.fetch;
  const systems = [];
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /^http:\/\/mock\.invalid\//);
    const request = JSON.parse(init.body);
    systems.push(request.messages[0]);
    return request.stream
      ? new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Проверено' } }] }) + '\n\ndata: [DONE]\n\n')
      : new Response(JSON.stringify({ choices: [{ message: { content: 'Проверено' } }] }));
  };
  try {
    db.prepare("INSERT INTO agents (slug, system_prompt, model, created_at, updated_at) VALUES ('home', 'Старое имя', 'mock', 0, 0)").run();
    // Exactly the lookup used by routes/data.ts (the statement is cached, not its row).
    const lookup = db.prepare('SELECT * FROM agents WHERE slug = ?');
    const run = () => runAgent({ agent: lookup.get('home'), station: null, messages: [{ role: 'user', content: 'Как тебя зовут?' }] });
    await run();
    db.prepare('UPDATE agents SET system_prompt = ? WHERE slug = ?').run('[Имя агента] Тебя зовут НовоеИмя.\nИсходный текст', 'home');
    await run();
    assert.equal(systems[1].role, 'system');
    assert.match(systems[0].content, /Старое имя/);
    assert.match(systems[1].content, /Тебя зовут НовоеИмя/);
    assert.doesNotMatch(systems[1].content, /Старое имя/);
  } finally {
    globalThis.fetch = realFetch;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
