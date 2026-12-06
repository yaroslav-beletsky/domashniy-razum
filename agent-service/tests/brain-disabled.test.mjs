import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';

// OPENCLAW_ENABLED не задан (default 0): станции с brain='openclaw' в БД
// всё равно идут прежним legacy-путём — это и есть глобальная строка отката.
process.env.PERSONA_FILE = path.resolve('config/persona.home.yaml');
// OPENCLAW_* не выставляем.

const { db } = await import('../dist/db.js');
const { hashStationKey } = await import('../dist/auth.js');

db.prepare(
  "insert into agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock','[]',3,12000,250,1,0,0)",
).run();
const key = `sk-station-detskaya-dis-testkey1234`;
db.prepare(
  'insert or ignore into stations(device,key_hash,room,brain,agent_id,created_at,updated_at) values(?,?,?,?,?,0,0)',
).run('detskaya-dis', hashStationKey(key), 'Детская', 'openclaw', db.prepare("select id from agents where slug='home'").get().id);

const savedFetch = globalThis.fetch;
let foreign = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('http://mock.invalid')) {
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
  foreign.push(u);
  return new Response('unexpected network', { status: 500 });
};

test('OPENCLAW_ENABLED=0: brain=openclaw в БД не активирует OpenClaw', async () => {
  const express = (await import('express')).default;
  const { dataRouter } = await import('../dist/routes/data.js');
  const app = express();
  app.use(express.json());
  app.use(dataRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  try {
    const j = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve(JSON.parse(data)));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'agent:home', messages: [{ role: 'user', content: 'привет' }] }));
    });
    assert.equal(j.agent_meta.brain, 'legacy');
    assert.equal(j.choices[0].message.content, 'ответ модели');
    assert.equal(foreign.length, 0, 'никаких внешних вызовов, кроме LLM');
  } finally {
    server.close();
    globalThis.fetch = savedFetch;
  }
});
