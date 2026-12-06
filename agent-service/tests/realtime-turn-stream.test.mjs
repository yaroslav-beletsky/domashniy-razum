import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import { createServer } from '../../ha-bridge/src/app.mjs';
import { createAgentClient } from '../../ha-bridge/src/agent-client.mjs';

const SECRET = 'sk-secret-fixture-private';
const TRACE_TEXT = 'never-copy-this-fixture-text';
const ADMIN = 'fixture-admin-token';
const BRIDGE = 'fixture-bridge-token';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

const headers = (key) => ({ authorization: `Bearer ${key}` });

async function stream(t, base, key, path, cursor) {
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const r = await fetch(`${base}${path}`, { headers: { ...headers(key), ...(cursor ? { 'last-event-id': cursor } : {}) }, signal: ctrl.signal });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/event-stream/);
  assert.match(r.headers.get('cache-control'), /no-store/);
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  return {
    close: () => ctrl.abort(),
    async next() {
      while (true) {
        const idx = text.indexOf('\n\n');
        if (idx >= 0) {
          const block = text.slice(0, idx);
          text = text.slice(idx + 2);
          if (block.startsWith(':')) continue;
          assert.doesNotMatch(block, new RegExp(`${SECRET}|${TRACE_TEXT}|https?://|playback|tts|metadata`));
          const lines = block.split('\n');
          const id = lines[0].startsWith('id: ') ? lines.shift().slice(4) : undefined;
          const [type, data] = lines;
          return { id, type: type.slice(7), data: JSON.parse(data.slice(6)) };
        }
        const { done, value } = await reader.read();
        assert.equal(done, false);
        text += value;
      }
    },
  };
}

test('agent → bridge: реальные этапы до ответа 5 с, изоляция, resume, gap/reset и отказ', { timeout: 20_000 }, async (t) => {
  let backendCalls = 0;
  const backend = await listen(t, http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    backendCalls++;
    if (body.model === 'slow') await sleep(5000);
    res.writeHead(body.model === 'broken' ? 502 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: TRACE_TEXT } }] }));
  }));
  Object.assign(process.env, { LITELLM_BASE_URL: `${backend}/v1`, AGENT_ADMIN_TOKEN: ADMIN, TURN_STREAM_ENABLED: '1',
    HOME_DISPATCH: '1', HOME_PROVIDER: 'none', OPENCLAW_ENABLED: '0' });
  const { db } = await import('../dist/db.js');
  const { hashStationKey } = await import('../dist/auth.js');
  const { dataRouter } = await import('../dist/routes/data.js');
  const { adminRouter } = await import('../dist/routes/admin.js');
  const agentId = db.prepare("INSERT INTO agents(slug, system_prompt, model, tools_enabled, created_at, updated_at) VALUES ('trace-fixture','','unused','[]',0,0)").run().lastInsertRowid;
  const addStation = (name) => {
    const key = `sk-station-${name}-fixture-only`;
    const id = db.prepare('INSERT INTO stations(device,key_hash,agent_id,created_at,updated_at) VALUES (?,?,?,0,0)').run(name, hashStationKey(key), agentId).lastInsertRowid;
    return { id, key, path: `/v1/stations/${id}/turn-stream` };
  };
  const a = addStation('alpha-fixture');
  const b = addStation('beta-fixture');
  const app = express();
  app.use(express.json(), dataRouter);
  app.use('/admin', adminRouter);
  const base = await listen(t, http.createServer(app));
  const agent = createAgentClient({ baseUrl: base.replace('127.0.0.1', 'agent-service'), token: ADMIN,
    fetchImpl: (url, opts) => fetch(url.replace('agent-service', '127.0.0.1'), opts) });
  const bridgeOpts = { agent, haToken: BRIDGE, scopes: ['turns.read'], turnStations: [a.id, b.id, 99999] };
  const bridge = await listen(t, createServer(bridgeOpts));
  const bridgeA = await listen(t, createServer({ ...bridgeOpts, turnStations: [a.id] }));
  const denied = await listen(t, createServer({ ...bridgeOpts, scopes: ['events.read'] }));
  const status = (host, path, key, more = {}) => fetch(host + path, { headers: { ...headers(key), ...more } }).then(async (r) => { await r.text(); return r.status; });
  assert.equal(await status(base, `/admin/stations/${a.id}/turn-stream`, a.key), 401);
  assert.equal(await status(bridge, a.path, 'wrong'), 401);
  assert.equal(await status(denied, a.path, BRIDGE), 403);
  assert.equal(await status(bridgeA, b.path, BRIDGE), 403);
  assert.equal(await status(bridge, '/v1/stations/99999/turn-stream', BRIDGE), 404);
  assert.equal(await status(bridge, a.path, BRIDGE, { 'last-event-id': TRACE_TEXT }), 400);
  const empty = await stream(t, bridge, BRIDGE, a.path, `${a.id}.aabbccdd-1111-2222-3333-aabbccddeeff.13`);
  assert.deepEqual(await empty.next(), { id: undefined, type: 'reset', data: { station_id: a.id, seq: 0, code: 'cursor_reset' } });
  empty.close();

  const post = (s, model) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { ...headers(s.key), 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: `${TRACE_TEXT} ${SECRET}` }], metadata: { url: 'https://never.invalid' } }),
  }).then(async (r) => { await r.text(); return r.status; });

  const live = await stream(t, bridge, BRIDGE, a.path);
  let replied = false;
  const startedAt = performance.now();
  const slow = post(a, 'slow').then((r) => { replied = true; return r; });
  const initial = [await live.next(), await live.next(), await live.next()];
  assert.deepEqual(initial.map((r) => r.data.kind), ['asr.received', 'route.selected', 'model.started']);
  assert.equal(initial[1].data.backend, 'litellm');
  assert.equal(replied, false);
  assert.ok(performance.now() - startedAt < 4000);
  live.close();

  // Force >200 rows and then overflow B while A's live request is still in flight.
  const firstB = await stream(t, bridge, BRIDGE, b.path);
  assert.equal(await post(b, 'agent:trace-fixture'), 200);  // deterministic local reply, no model
  const bCursor = (await firstB.next()).id;
  assert.equal((await firstB.next()).data.backend, 'local');
  assert.equal((await firstB.next()).data.kind, 'stage.failed');
  assert.equal((await firstB.next()).data.kind, 'reply.sent');
  firstB.close();
  for (let i = 0; i < 70; i++) assert.equal(await post(b, 'agent:trace-fixture'), 200);
  assert.equal(backendCalls, 1);
  const bGap = await stream(t, bridge, BRIDGE, b.path, bCursor);
  const gap = await bGap.next();
  assert.equal(gap.type, 'reset');
  assert.equal(gap.data.code, 'cursor_expired');
  assert.ok(gap.data.seq > 0);
  assert.equal((await bGap.next()).data.seq, gap.data.seq + 1);
  bGap.close();

  // Resume from seq=2: replay model.started and seamlessly follow completion.
  const resumed = await stream(t, bridge, BRIDGE, a.path, initial[1].id);
  assert.deepEqual(await resumed.next(), initial[2]);
  const finished = await resumed.next();
  const reply = await resumed.next();
  assert.equal(await slow, 200);
  assert.ok(performance.now() - startedAt >= 5000);
  assert.deepEqual([finished.data.kind, reply.data.kind], ['model.finished', 'reply.sent']);
  assert.deepEqual([...initial, finished, reply].map(({ data }) => data.seq), [1, 2, 3, 4, 5]);
  for (const { data } of [...initial, finished, reply]) {
    assert.equal(data.station_id, a.id);
    assert.equal(data.turn_id, initial[0].data.turn_id);
    assert.deepEqual(Object.keys(data).sort(), ['station_id', 'seq', 'turn_id', 'ts_ms', 'kind',
      ...(data.kind === 'route.selected' || data.kind.startsWith('model.') ? ['backend'] : [])].sort());
  }

  assert.equal(await post(a, 'broken'), 502);
  const failed = [];
  for (let i = 0; i < 6; i++) failed.push((await resumed.next()).data);
  assert.deepEqual(failed.filter((e) => e.kind === 'stage.failed').map((e) => e.code), ['model_failed', 'reply_http_error']);
  assert.equal(failed.some((e) => e.kind === 'reply.sent'), false);
  const wrongStation = await stream(t, bridge, BRIDGE, b.path, reply.id);
  assert.equal((await wrongStation.next()).data.code, 'cursor_reset');
  assert.equal((await wrongStation.next()).data.station_id, b.id);
});

test('адаптер проецирует белый список и не пересылает события чужой станции', { timeout: 5000 }, async (t) => {
  const epoch = 'aabbccdd-1111-2222-3333-aabbccddeeff';
  const block = (station, kind) => `id: ${station}.${epoch}.1\nevent: turn\ndata: ${JSON.stringify({ station_id: station, seq: 1,
    kind, ts_ms: 10, turn_id: epoch, text: TRACE_TEXT, meta: { token: SECRET, url: 'https://never.invalid' } })}\n\n`;
  const agent = { turnStream: () => new Response(new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode(block(1, 'asr.received')));
    setTimeout(() => { try { c.enqueue(new TextEncoder().encode(block(2, 'reply.sent'))); c.close(); } catch {} }, 50);
  } }), { headers: { 'content-type': 'text/event-stream' } }) };
  const bridge = await listen(t, createServer({ agent, haToken: BRIDGE, scopes: ['turns.read'], turnStations: [1, 2] }));
  const live = await stream(t, bridge, BRIDGE, '/v1/stations/1/turn-stream');
  assert.equal((await live.next()).data.kind, 'asr.received');
  await assert.rejects(() => live.next());
});

test('agent: зависший write не наращивает очередь, слот освобождается после таймаута', async () => {
  const { serveTurnStream, withVoiceTurn } = await import('../dist/voice/realtime.js');
  const stall = () => Object.assign(new EventEmitter(), { req: new EventEmitter(), set() {}, flushHeaders() {}, writes: 0,
    write() { this.writes++; return false; }, sendStatus(status) { this.statusCode = status; },
    destroy() { this.destroyed = true; this.emit('close'); } });
  const slow = Array.from({ length: 16 }, () => stall());
  for (const res of slow) serveTurnStream(101, undefined, res, 40);
  const denied = stall();
  serveTurnStream(101, undefined, denied, 40);
  assert.equal(denied.statusCode, 429);
  for (let i = 0; i < 10; i++) withVoiceTurn(101, new EventEmitter(), () => {});
  assert.ok(slow.every((res) => res.writes === 1));
  await Promise.race([Promise.all(slow.map((r) => once(r, 'close'))), sleep(500).then(() => assert.fail('timeout'))]);
  const retry = stall();
  serveTurnStream(101, undefined, retry, 40);
  assert.equal(retry.statusCode, undefined);
  retry.req.emit('aborted');
  assert.equal(retry.destroyed, true);
});
