import test from 'node:test';
import assert from 'node:assert/strict';

process.env.QUASAR_IOT_TOKEN = 'mock-token';
process.env.KEY_PEPPER = 'mock-pepper';
const { yandexDeviceAction, yandexGroupAction } = await import('../dist/mcp/yandex-iot.js');
const device = { id: 'mock-light', name: 'Лампа', capabilities: [] };

test('device/group response body errors must not become blind success', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => { throw new DOMException('timeout', 'TimeoutError'); } });
  try {
    for (const action of [yandexDeviceAction, yandexGroupAction]) {
      await assert.rejects(action(device, 'off', null, 8000), { name: 'TimeoutError' });
    }
  } finally { globalThis.fetch = realFetch; }
});
