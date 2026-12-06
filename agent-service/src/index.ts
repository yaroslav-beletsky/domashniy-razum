import { config, assertBootConfig } from "./config.js";
import { loadSecrets } from "./secrets.js";
import { audit } from "./db.js";
import { createApps } from "./http-apps.js";
import { assertDryRunRouteConfig } from "./dryrun-route.js";
import { assertMarkerConfig } from "./marker.js";
import { startHealthLoop, closeAll } from "./mcp/pool.js";
import { initOwnerMcp, closeOwnerConns } from "./mcp/owner-registry.js";
import { startStationMonitor } from './notify/station-monitor.js';
import { startYandexHouseholdCache } from './mcp/yandex-iot.js';
import { startHomeCatalog } from './home/ha.js';

assertBootConfig();
loadSecrets();
// Адресный dry_run маршрут: включённый, но битый конфиг (не-TLS upstream,
// нет ключа/станции) — fail-closed, сервис не стартует. Off — no-op.
assertDryRunRouteConfig();
// Marker-only режим: те же требования fail-closed. Off — no-op.
assertMarkerConfig();
const stopHouseholdCache = config.quasarIotToken ? startYandexHouseholdCache() : () => {};
const stopHomeCatalog = startHomeCatalog();

const { voice, facade, admin } = createApps();
const server = voice.listen(config.port, config.host, () => {
  console.log(`[agent-service] listening on ${config.host}:${config.port}`);
  audit("boot", { port: config.port });
});
const facadeServer = facade.listen(config.facadePort, '0.0.0.0', () => {
  console.log(`[agent-service] Facade listening on Docker port ${config.facadePort}`);
});
const adminServer = admin.listen(config.adminPort, config.adminHost, () => {
  console.log(`[agent-service] admin listening on ${config.adminHost}:${config.adminPort}`);
});

// MCP_ENABLED=0 — глобальный рубильник: DB-режим health-луп не стартует,
// file mode не инициализируется (watcher/соединений нет).
if (config.mcpEnabled) startHealthLoop(config.healthIntervalMs);
initOwnerMcp();
startStationMonitor();

let shuttingDown = false;
async function shutdown(sig: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[agent-service] ${sig}: shutting down`);
  server.close();
  facadeServer.close();
  adminServer.close();
  stopHouseholdCache();
  stopHomeCatalog();
  await closeAll().catch(() => {});
  await closeOwnerConns().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
