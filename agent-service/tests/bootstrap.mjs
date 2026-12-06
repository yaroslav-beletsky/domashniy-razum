import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, after } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'station-isolated-'));
for (const key of Object.keys(process.env)) {
  if (/TOKEN|SECRET|PEPPER|API_KEY|CHAT_ID|USER_ID|AGENT_DB|LITELLM|QUASAR|HA_URL|PANEL_URL|PANEL_SERVICE_SOCKET|GLAGOL|STATION_SCENE_RECEIPT_KEY/.test(key)) delete process.env[key];
}
Object.assign(process.env, { AGENT_DB_PATH: join(dir, 'test.db'), AGENT_SECRETS_DIR: dir,
  KEY_PEPPER: 'test-only-pepper', ALERTS_ENABLED: '0', STATION_MONITOR: '0',
  HOME_OPS_DIR: join(dir, 'home-ops'),
  LITELLM_BASE_URL: 'http://mock.invalid/v1', LITELLM_API_KEY: 'test-only-key', STATIONS_LAN_SUBNET: '192.168.88' });
const realFetch = globalThis.fetch;
const denyExternal = (url, ...args) => {
  if (new URL(String(url)).hostname !== '127.0.0.1') throw new Error('TEST_EXTERNAL_NETWORK_DENIED');
  return realFetch(url, ...args);
};
globalThis.fetch = denyExternal;
afterEach(async () => {
  const { drainBackground } = await import('../dist/background.js');
  await drainBackground();
});
after(() => { rmSync(dir, { recursive: true, force: true }); });
