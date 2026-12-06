import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const dir = mkdtempSync(join(tmpdir(), 'iot-reliability-'));
process.env.KEY_PEPPER = 'test';
process.env.QUASAR_IOT_TOKEN = 'mock-secret-not-to-persist';
process.env.AGENT_DB_PATH = join(dir, 'audit.db');
process.env.ALERTS_ENABLED = '0';
const iot = await import('../dist/mcp/yandex-iot.js');
const cap = (on, timestamp) => ({ type: 'devices.capabilities.on_off', state: { instance: 'on', value: on, updated_at: timestamp } });
const device = { id: 'lamp', name: 'Свет', type: 'devices.types.light', capabilities: [cap(false)] };
const error = 'speaker unreachable UNIPROXY_NO_DEVICE_RESPONSE [DEVICE_UNREACHABLE]';
test('speaker uncertainty: delayed live on, old matching timestamp, and readback failure', async () => {
  const original = fetch;
  try {
    globalThis.fetch = async () => { await delay(10); return Response.json({ capabilities: [cap(true)] }); };
    let r = await iot.readbackAction(device, 'on', error, Date.now());
    assert.match(r.text, /Сейчас включено, подтверждение команды не получено/);
    assert.equal(r.details.matches, true); assert.equal(r.details.stateUpdatedAfterCommand, false);
    globalThis.fetch = async () => Response.json({ capabilities: [cap(true, '2020-01-01T00:00:00Z')] });
    r = await iot.readbackAction(device, 'on', error, Date.now());
    assert.equal(r.details.stateUpdatedAfterCommand, false); assert.doesNotMatch(r.text, /выполнено/);
    globalThis.fetch = async () => { throw new Error('private technical stack'); };
    r = await iot.readbackAction(device, 'on', error, Date.now());
    assert.match(r.text, /Результат пока неизвестен/);
    assert.doesNotMatch(r.text, /UNIPROXY|DEVICE_|stack|обесточ/);
    assert.ok(r.text.length < 180);
  } finally { globalThis.fetch = original; }
});
test('expired LKG survives timeout; background refresh is single-flight', async () => {
  const original = fetch, realNow = Date.now;
  let now = realNow(), calls = 0, release;
  Date.now = () => now;
  globalThis.fetch = async () => { calls++; return Response.json({ devices: [device], rooms: [], groups: [] }); };
  const snapshot = join(dir, 'household.json');
  const stop = iot.startYandexHouseholdCache(snapshot);
  try {
    await iot.yandexHousehold(100, true);
    assert.equal(statSync(snapshot).mode & 0o777, 0o600);
    const persisted = readFileSync(snapshot, 'utf8');
    assert.doesNotMatch(persisted, /mock-secret|"state"|"value"/);
    const restarted = await import('../dist/mcp/yandex-iot.js?restart-test');
    globalThis.fetch = async () => { throw new Error('offline after restart'); };
    const stopRestarted = restarted.startYandexHouseholdCache(snapshot);
    try {
      const saved = await restarted.yandexHousehold(100);
      assert.equal(saved.devices[0].id, 'lamp');
      assert.equal(saved.devices[0].capabilities[0].state, undefined);
    } finally { stopRestarted(); }
    now += 3 * 60 * 60_000;
    globalThis.fetch = async () => { calls++; await new Promise(r => { release = r; }); throw new Error('network timeout'); };
    const before = calls;
    assert.equal((await iot.yandexHousehold(100)).devices[0].id, 'lamp');
    await iot.yandexHousehold(100); await iot.yandexHousehold(100);
    assert.equal(calls, before + 1);
    release();
  } finally { stop(); await (await import('../dist/background.js')).drainBackground(); Date.now = realNow; globalThis.fetch = original; }
});