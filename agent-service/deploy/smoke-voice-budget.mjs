// Runs against an ephemeral server in the candidate container (`--network none`).
import express from 'express';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

const fetchHttp = globalThis.fetch;
let calls = 0;
globalThis.fetch = async (url, opts) => {
  if (!String(url).startsWith('http://fake-gateway/')) return fetchHttp(url, opts);
  calls++;
  assert.equal(opts.headers['x-openclaw-session-key'], 'agent:brain:stations');
  await sleep(60);
  return Response.json({ choices: [{ message: { content: ' MEDIA: /screenshot.jpg\r\n' }, finish_reason: 'stop' }] });
};
const { adminRouter } = await import('../dist/routes/admin.js');
const { dataRouter } = await import('../dist/routes/data.js');
const { hashStationKey } = await import('../dist/auth.js');
const { db } = await import('../dist/db.js');
const agent = db.prepare("INSERT INTO agents(slug,model,budget_ms,created_at,updated_at) VALUES ('voice-smoke','unused',20,0,0)").run().lastInsertRowid;
const key = 'sk-station-voice-smoke-fixture';
const station = db.prepare("INSERT INTO stations(device,key_hash,agent_id,brain,created_at,updated_at) VALUES ('fixture',?,?,'openclaw',0,0)")
  .run(hashStationKey(key), agent).lastInsertRowid;
const app = express();
app.use(express.json(), dataRouter);
app.use('/admin', adminRouter);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const request = (path, token, body, method = body ? 'POST' : 'GET') => fetchHttp(base + path, { method, headers: {
  'content-type': 'application/json', authorization: `Bearer ${token}`,
}, body: body && JSON.stringify(body) });
try {
  const budget = `/admin/stations/${station}/voice-budget`;
  assert.equal((await request(budget, 'wrong')).status, 401);
  assert.equal((await (await request(budget, 'fixture-admin')).json()).effective_s, 12);
  assert.equal((await request(budget, 'fixture-admin', { override_s: 9.5 }, 'PATCH')).status, 400);
  assert.equal((await (await request(budget, 'fixture-admin', { override_s: 24 }, 'PATCH')).json()).effective_s, 24);
  const body = { model: 'agent:voice-smoke', messages: [{ role: 'user', content: 'Почему небо голубое?' }] };
  for (const mode of ['1', '0']) {
    process.env.HOME_DISPATCH = mode;
    const r = await request('/v1/chat/completions', key, body);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).choices[0].message.content, 'Снимок в чате');
  }
  assert.equal(calls, 2);
  assert.equal((await request('/v1/chat/completions', key, { ...body, model: 'agent:missing' })).status, 404);
  const probePath = `/admin/stations/${station}/voice-delay-probe`;
  assert.equal((await request(probePath, key, { delays_s: [8], trigger: 'Проба' }, 'PATCH')).status, 401);
  assert.equal((await request(probePath, 'fixture-admin', { delays_s: [8], trigger: 'Проба' }, 'PATCH')).status, 200);
  assert.equal((await request(probePath, 'fixture-admin', { delays_s: null }, 'PATCH')).status, 204);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit WHERE event='voice.response_sent'").get().n, 2);
  console.log('overlay smoke: both routes, MEDIA, settings, auth, audit, sequence arm/disarm: OK');
} finally {
  server.close();
  server.closeAllConnections();
  db.close();
}
