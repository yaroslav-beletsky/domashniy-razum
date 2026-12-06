import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { forwardTurnStream } from '../src/turn-stream.mjs';

const cursor = '1.aabbccdd-1111-2222-3333-aabbccddeeff.1';
const row = { seq: 1, station_id: 1, kind: 'asr.received', ts_ms: 12, turn_id: cursor.split('.')[1] };
const block = (data) => `id: ${cursor}\nevent: turn\ndata: ${JSON.stringify(data)}\n\n`;
const response = (ok = true) => Object.assign(new EventEmitter(), {
  writes: [], writeHead() { this.headersSent = true; }, flushHeaders() {}, end() { this.ended = true; },
  write(frame) { this.writes.push(frame); return ok; }, destroy() { this.destroyed = true; this.emit('close'); },
});
const sse = (body) => new Response(body, { headers: { 'content-type': 'text/event-stream' } });

test('bridge rejects call on non-model failure and rejects unsafe call on model failure', async () => {
  for (const data of [{ ...row, call: 1 }, { ...row, kind: 'model.started', backend: 'litellm', call: 1 },
    { ...row, kind: 'stage.failed', code: 'model_failed', call: 2 ** 53 }]) {
    const res = response();
    await forwardTurnStream({ res, id: 1, agent: { turnStream: () => sse(block(data)) } });
    assert.deepEqual(res.writes, []);
    assert.equal(res.destroyed, true);
  }
  const res = response();
  await forwardTurnStream({ res, id: 1, agent: { turnStream: () => sse(block({ ...row, kind: 'stage.failed', code: 'model_failed', call: 1 })) } });
  assert.match(res.writes[0], /"call":1/);
});

test('bridge: heartbeat backpressure has a deadline and cancels upstream', { timeout: 1000 }, async () => {
  const res = response(false);
  let upstream;
  const keepAlive = setInterval(() => {}, 250);
  try {
    await forwardTurnStream({ res, id: 1, drainMs: 25, firstReadMs: 100, agent: { turnStream: (_, __, signal) => {
      upstream = signal;
      return sse(': keep-alive\n\n' + block(row));
    } } });
    assert.deepEqual(res.writes, [': keep-alive\n\n']);
    assert.equal(upstream.aborted, true);
    assert.equal(res.destroyed, true);
  } finally { clearInterval(keepAlive); }
});
