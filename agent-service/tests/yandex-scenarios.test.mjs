import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const dir = mkdtempSync(join(tmpdir(), 'iot-scenarios-'));
process.env.AGENT_DB_PATH = join(dir, 'test.db');
process.env.QUASAR_IOT_TOKEN = 'mock-secret';
process.env.KEY_PEPPER = 'test';
process.env.ALERTS_ENABLED = '0';
const iot = await import('../dist/mcp/yandex-iot.js');
const { smartHomeSelection } = await import('../dist/mcp/cloud-target.js');
const { db } = await import('../dist/db.js');
const scenarios = ['Включение проектора', 'Выключение проектора', 'Пауза проектор', 'Продолжить проектор', 'Чуть-чуть назад проектор']
  .map((name, i) => ({ id: `s${i}`, name }));
const home = { devices: [], groups: [], rooms: [], scenarios };
const original = fetch;
let posts = [], household = home, response = () => Response.json({ status: 'ok', request_id: 'test-request' });
globalThis.fetch = async (url, init = {}) => {
  assert.ok(String(url).startsWith('https://api.iot.yandex.net/'));
  if (init.method === 'POST') {
    posts.push({ url: String(url), body: init.body });
    return response(init);
  }
  assert.equal(String(url), 'https://api.iot.yandex.net/v1.0/user/info');
  return Response.json(household);
};

test('scenario intent/subject, explicit exact run, device priority and conflict', () => {
  for (const [action, phrase, id] of [
    ['on', 'включи проектор', 's0'], ['off', 'выключи проектор', 's1'],
    ['pause', 'поставь проектор на паузу', 's2'], ['resume', 'продолжи проектор', 's3'],
  ]) {
    assert.deepEqual(smartHomeSelection(home, phrase, action).map(t => t.hit.id), [id]);
    assert.deepEqual(smartHomeSelection(home, phrase, 'resolve').map(t => t.hit.id), [id]);
  }
  assert.equal(smartHomeSelection(home, 'Пауза проектор', 'on').length, 0);
  assert.equal(smartHomeSelection(home, 'Выключение проектора', 'on').length, 0);
  assert.equal(smartHomeSelection(home, 'телевизор', 'on').length, 0);
  assert.equal(smartHomeSelection(home, 'проектор', 'toggle').length, 0);
  assert.equal(smartHomeSelection(home, 'проектор', 'run_scenario').length, 0);
  assert.deepEqual(smartHomeSelection(home, 'Чуть-чуть назад проектор', 'run_scenario').map(t => t.hit.id), ['s4']);
  const device = { id: 'd', name: 'Проектор', type: 'devices.types.media_device' };
  assert.deepEqual(smartHomeSelection({ ...home, devices: [device] }, 'проектор', 'on').map(t => t.hit.id), ['d']);
  assert.equal(smartHomeSelection({ ...home, devices: [device, { ...device, id: 'd2' }] }, 'проектор', 'on').length, 3);
});

test('scenarios persist in owner-bound LKG without states/secrets and survive offline restart', async () => {
  const file = join(dir, 'household.json');
  household = { ...home, scenarios: scenarios.map(s => ({ ...s, state: 'must-not-persist' })) };
  const stop = iot.startYandexHouseholdCache(file);
  try {
    await iot.yandexHousehold(100, true);
    const raw = readFileSync(file, 'utf8');
    assert.doesNotMatch(raw, /mock-secret|must-not-persist|"state"/);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(raw).household.scenarios, scenarios);
    globalThis.fetch = async () => { throw new Error('offline'); };
    const restarted = await import('../dist/mcp/yandex-iot.js?scenario-restart');
    const stopRestart = restarted.startYandexHouseholdCache(file);
    try { assert.deepEqual((await restarted.yandexHousehold(100)).scenarios, scenarios); }
    finally { stopRestart(); }
  } finally {
    stop(); await (await import('../dist/background.js')).drainBackground(); globalThis.fetch = original; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
