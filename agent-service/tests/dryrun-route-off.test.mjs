import test from 'node:test';
import assert from 'node:assert/strict';

// Без DRYRUN_ROUTE_ENABLED и без MARKER_ENABLED: оба режима выключены по
// умолчанию. Фразы/станции заданы (как будто кто-то забыл флаг) — не важно.
process.env.MARKER_STATION = 'kabinet';
process.env.MARKER_AGENT = 'home';
process.env.MARKER_PHRASE = 'проверочный мармелад семь';
process.env.MARKER_UPSTREAM = 'http://127.0.0.1:4291/v1';
process.env.MARKER_KEY = 'marker-test-key-not-a-secret';

const { db } = await import('../dist/db.js');
const { hashStationKey } = await import('../dist/auth.js');
const { _setAlfredDepsForTests } = await import('../dist/alfred/service.js');
const { config } = await import('../dist/config.js');
const { matchesDryRunRoute, assertDryRunRouteConfig } = await import('../dist/dryrun-route.js');
const { isMarkerHit, assertMarkerConfig } = await import('../dist/marker.js');

/** Off по умолчанию: даже точная привязка (kabinet + agent:home) и точная
 *  маркерная фраза идут обычным путём через раннер; upstream/нейтральная
 *  фраза/marker-trace не существуют. */

db.prepare(
  "insert into agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock','[]',3,12000,250,1,0,0)",
).run();
const homeId = db.prepare("select id from agents where slug='home'").get().id;
const key = `sk-station-kabinet-testkey1234567890`;
db.prepare(
  'insert into stations(device,key_hash,room,alfred_mode,agent_id,created_at,updated_at) values(?,?,?,?,?,0,0)',
).run('kabinet', hashStationKey(key), null, 'off', homeId);

const savedFetch = globalThis.fetch;
let llmCalls = 0;
let upstreamCalls = 0;

test('off: маршрут и маркер не совпадают, boot-asserts молчат', () => {
  assert.equal(config.dryRunRoute, false);
  assert.equal(config.markerEnabled, false);
  assert.equal(matchesDryRunRoute('kabinet', 'home'), false);
  assert.equal(
    isMarkerHit({ messages: [{ role: 'user', content: 'проверочный мармелад семь' }] }, 'kabinet', 'home'),
    false,
  );
  assert.doesNotThrow(() => assertDryRunRouteConfig());
  assert.doesNotThrow(() => assertMarkerConfig());
});

test('off: kabinet + agent:home идёт обычным путём (раннер/LLM)', async () => {
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1:4191')) {
      upstreamCalls++;
      return new Response('must not be called', { status: 500 });
    }
    if (!u.startsWith('http://mock.invalid')) return new Response('unexpected', { status: 500 });
    llmCalls++;
    const body = JSON.parse(opts.body ?? '{}');
    if (body.stream) {
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'обычный ответ' } }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    return Response.json({ choices: [{ message: { content: 'обычный ответ' } }] });
  };
  _setAlfredDepsForTests(null);
  const express = (await import('express')).default;
  const { dataRouter } = await import('../dist/routes/data.js');
  const app = express();
  app.use(express.json());
  app.use(dataRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const http = await import('node:http');
    const r = await new Promise((resolve, reject) => {
      const req = http.request(
        `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
        { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'agent:home', messages: [{ role: 'user', content: 'проверочный мармелад семь' }] }));
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.choices[0].message.content, 'обычный ответ');
    assert.equal(llmCalls, 1, 'раннер вызван, как раньше');
    assert.equal(upstreamCalls, 0, 'изолированный handler не существует для клиента');
    assert.equal(db.prepare("select count(*) n from audit where event like 'dryrun_route.%'").get().n, 0);
    assert.equal(db.prepare("select count(*) n from audit where event like 'marker.%'").get().n, 0);
  } finally {
    await new Promise((r) => server.close(r));
    globalThis.fetch = savedFetch;
  }
});
