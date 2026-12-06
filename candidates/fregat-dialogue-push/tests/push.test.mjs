import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import { createDelivery, coreTransport } from '../out/bridge/src/push.mjs';
import { createApp } from '../../fregat-dialogue/baseline/bridge/src/app.mjs';
import http from 'node:http';

const device = '192.168.88.27-5555';
const id = 10;
const now = 1_800_000_000_000;
const challenge = 'a'.repeat(64);
const pair = generateKeyPairSync('ed25519');

test('one in-flight, challenge first, exact signature and narrow projection', async () => {
  const steps = [];
  const send = createDelivery({ key: pair.privateKey, now: () => now, secrets: ['hidden-secret'],
    inventory: async () => { steps.push('inventory'); return [{ id, device }]; },
    audit: async () => { steps.push('audit'); return [
      { id: 2, station_id: id, ts: now - 1, event: 'voice.asr', meta: JSON.stringify({ station: device, text: '<img>', prompt: 'hidden' }) },
      { id: 3, station_id: id, ts: now - 1, event: 'voice.final', meta: JSON.stringify({ station: device, text: 'hidden-secret', route: 'openclaw' }) },
      { id: 4, station_id: id, ts: now - 1, event: 'voice.asr', meta: JSON.stringify({ station: 'different', text: 'hidden' }) },
    ]; },
    transport: async (endpoint, raw, headers) => {
      steps.push(endpoint);
      if (endpoint === 'challenge') return Buffer.from(JSON.stringify({ challenge }));
      const signed = Buffer.concat([Buffer.from(`station-llm-dialogue-v1\nPOST\n/api/station_llm/dialogue-push/v1/snapshot\n${challenge}\n`), raw]);
      assert.equal(headers['x-dialogue-challenge'], challenge);
      assert.ok(verify(null, signed, pair.publicKey, Buffer.from(headers['x-dialogue-signature'], 'hex')));
      assert.deepEqual(JSON.parse(raw), { v: 1, device, station_id: id, captured_ms: now, source: 'voice_audit',
        heard: [{ ts_ms: now - 1, text: '<img>' }], speech: [], openclaw_final: null });
    },
  });
  assert.deepEqual(await Promise.all([send(), send()]), [true, false]);
  assert.deepEqual(steps, ['challenge', 'inventory', 'audit', 'snapshot']);
});

test('wrong station binding prevents audit; malformed challenge prevents all reads; HTTPS-only origin', async () => {
  let auditCalls = 0, deliveries = 0;
  const send = createDelivery({ key: pair.privateKey, inventory: async () => [{ id, device }, { id: 2, device }],
    audit: async () => { auditCalls++; return []; },
    transport: async (endpoint) => {
      deliveries++;
      if (endpoint === 'challenge') return Buffer.from(JSON.stringify({ challenge }));
    },
  });
  assert.equal(await send(), false);
  assert.equal(auditCalls, 0);
  assert.equal(deliveries, 1);
  const malformed = createDelivery({ key: pair.privateKey,
    inventory: async () => { deliveries++; return []; },
    audit: async () => { auditCalls++; return []; },
    transport: async () => Buffer.from(JSON.stringify({ challenge, extra: true })) });
  assert.equal(await malformed(), false);
  assert.equal(deliveries, 1);
  assert.equal(auditCalls, 0);
  for (const origin of ['http://synthetic', 'https://x/path', 'https://x?redirect=1', 'https://user@x']) {
    assert.throws(() => coreTransport(origin, null));
  }
});

test('network GET for dialogue is absent from bridge even with existing bearer', async (t) => {
  const app = createApp({ haToken: 'synthetic', agent: {}, registry: {}, bridgeId: 'fixture', scopes: ['dialogue.read'] });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  const opt = { headers: { authorization: 'Bearer synthetic' } };
  assert.equal((await fetch(`${url}/stations/10/dialogue`, opt)).status, 404);
  assert.ok(!(await (await fetch(url, opt)).json()).scopes.includes('dialogue.read'));
});
