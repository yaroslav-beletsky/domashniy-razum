import test from 'node:test';
import assert from 'node:assert/strict';
process.env.KEY_PEPPER = 'test-pepper';
const { yandexHousehold } = await import('../dist/mcp/yandex-iot.js');
test('fresh cache is instant; stale cache returns without blocking and refreshes only once', async () => {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let now = realNow(), calls = 0, release;
  Date.now = () => now;
  globalThis.fetch = async () => {
    calls++;
    if (calls > 1) await new Promise(resolve => { release = resolve; });
    return new Response(JSON.stringify({ devices: [{ id: String(calls), name: 'mock' }] }));
  };
  try {
    await yandexHousehold(1000);
    assert.equal((await yandexHousehold(1000)).devices[0].id, '1');
    now += 5 * 60000 + 1;
    const start = performance.now();
    assert.equal((await yandexHousehold(1000)).devices[0].id, '1');
    assert.ok(performance.now() - start < 30);
    await yandexHousehold(1000);
    assert.equal(calls, 2);
    release();
    await yandexHousehold(1000, true);
    assert.equal((await yandexHousehold(1000)).devices[0].id, '2');
  } finally { await (await import('../dist/background.js')).drainBackground(); Date.now = realNow; globalThis.fetch = realFetch; }
});
