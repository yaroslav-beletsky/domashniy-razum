import test from 'node:test';
import assert from 'node:assert/strict';
import { stationAddress } from '../dist/station-network.js';
import { config } from '../dist/config.js';
import { dialTargetFor, glagolCommand, glagolExchange } from '../dist/mcp/glagol.js';
import { panelRequest } from '../dist/panel-client.js';

test('only explicit private /24 and canonical legacy address variants', () => {
  for (const id of ['192.168.88.27', '192.168.88.27-5555', '192.168.88.27:5555']) {
    assert.equal(stationAddress(id)?.serial, '192.168.88.27:5555');
  }
  for (const id of ['192.168.89.27', '192.168.88.0', '192.168.88.255', 'http://192.168.88.27', '192.168.88.027', '192.168.88.27:0', '192.168.88.27:65536', 'localhost', '::1', '192.168.88.27\n']) assert.equal(stationAddress(id), null);
  assert.equal(stationAddress('192.168.88.27', ''), null);
  assert.equal(stationAddress('8.8.8.8', '8.8.8'), null);
});

test('Glagol rejects actual out-of-scope proxy and never opens transport', async () => {
  const ip = '192.168.88.27';
  try {
    for (const host of ['host.docker.internal', '127.0.0.1', '192.168.89.27']) {
      config.glagolEndpoints[ip] = { host, port: 1961 };
      assert.equal(dialTargetFor(ip), null);
      assert.equal((await glagolCommand(ip, '', {}, 100)).ok, false);
      assert.deepEqual((await glagolExchange(ip, '', { initial: {}, timeoutMs: 100 })).sent, []);
    }
    config.glagolEndpoints[ip] = { host: '192.168.88.29', port: 1961 };
    assert.deepEqual(dialTargetFor(ip), { host: '192.168.88.29', port: 1961 });
  } finally { delete config.glagolEndpoints[ip]; }
});

test('agent client does not fall back when service socket/secret are unset', async () => {
  assert.equal((await panelRequest('GET', '/api/stations', 100)).status, 503);
});
