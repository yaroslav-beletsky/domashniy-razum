import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';

test('shared voice serializes stations, rejects unadmitted/expired inputs and never exports history or client tools', async () => {
  const calls = [];
  let markHanging;
  let markDisconnected;
  const hanging = new Promise(r => { markHanging = r; });
  const disconnected = new Promise(r => { markDisconnected = r; });
  let release;
  let firstArrived;
  const first = new Promise(r => { firstArrived = r; });
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push({ key: req.headers['x-openclaw-session-key'], body: JSON.parse(raw) });
    if (calls.at(-1).body.messages[0].content === 'hang') {
      res.once('close', markDisconnected);
      markHanging();
      return;
    }
    if (calls.length === 1) await new Promise(r => { release = r; firstArrived(); });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  Object.assign(process.env, { OPENCLAW_BASE_URL: `http://127.0.0.1:${server.address().port}`, OPENCLAW_GATEWAY_TOKEN: 'fixture', OPENCLAW_SHARED_AGENT: 'brain', OPENCLAW_SHARED_STATIONS: 'a,b' });
  const { sharedVoiceChat, sharedChatTarget } = await import('../dist/openclaw/shared-chat.js');
  try {
    assert.throws(() => sharedChatTarget('other:main'));
    assert.equal(sharedChatTarget('brain').webPath, '/chat/brain/stations');
    assert.equal((await sharedVoiceChat('guest', 'user', () => 1000)).ok, false);
    assert.equal((await sharedVoiceChat('a', ' /reset', () => 1000)).ok, false);
    const now = Date.now();
    const a = sharedVoiceChat('a', 'first', () => now + 5000 - Date.now());
    await first;
    const expired = sharedVoiceChat('b', 'expired', () => now + 60 - Date.now());
    const b = sharedVoiceChat('b', 'second', () => now + 5000 - Date.now());
    assert.equal((await expired).ok, false);
    assert.equal(calls.length, 1);
    release();
    assert.deepEqual((await Promise.all([a, b])).map(x => x.ok), [true, true]);
    assert.deepEqual(calls, ['first', 'second'].map(content => ({ key: 'agent:brain:stations', body: { model: 'openclaw/brain', messages: [{ role: 'user', content }], stream: false, temperature: 0 } })));
    const deadline = Date.now() + 200;
    const active = sharedVoiceChat('a', 'hang', () => deadline - Date.now());
    await hanging;
    const nextDeadline = Date.now() + 3000;
    const next = sharedVoiceChat('b', 'after timeout', () => nextDeadline - Date.now());
    assert.match((await active).error, /deadline expired/);
    await disconnected; // реальный HTTP Gateway socket закрылся, не только Promise.race
    assert.equal((await next).ok, true);
  } finally {
    release?.();
    server.close();
    server.closeAllConnections();
  }
});
