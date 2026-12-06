import https from "node:https";
import { createAgentClient } from "./agent-client.mjs";
import { createApp } from "./app.mjs";
import { configProblems, loadConfig, readTlsMaterial } from "./config.mjs";
import { createRegistry } from "./registry.mjs";
import { logLine } from "./redact.mjs";

const config = loadConfig();
const problems = configProblems(config);
if (problems.length) {
  logLine("error", "адаптер не запущен: не хватает настроек", { missing: problems.join(",") });
  process.exit(1);
}

const material = readTlsMaterial(config.tls);
if (!material) {
  logLine("error", "сертификат адаптера не читается");
  process.exit(1);
}

const agent = createAgentClient({
  baseUrl: config.agentBaseUrl,
  token: config.agentToken,
  allowHosts: config.agentAllow,
});
const handler = createApp({
  bridgeId: config.bridgeId,
  haToken: config.haToken,
  agentToken: config.agentToken,
  writesEnabled: config.writesEnabled,
  scopes: config.scopes,
  dialogueStation: config.dialogueStation,
  dialogueToken: config.dialogueToken,
  subnet: config.subnet,
  agent,
  registry: createRegistry(),
});

let server;
try {
  server = https.createServer({
    cert: material.cert,
    key: material.key,
    minVersion: "TLSv1.2",
    ciphers: config.ciphers,
    honorCipherOrder: true,
    // Клиентский сертификат не запрашиваем: mutual TLS нет.
    // HA проверяет сертификат адаптера по своему закреплённому PEM,
    // адаптер проверяет HA по Bearer-токену.
    requestCert: false,
  }, (req, res) => { void handler(req, res); });
} catch {
  logLine("error", "сертификат адаптера не подходит");
  process.exit(1);
}

server.listen(config.port, config.host, () => {
  logLine("info", "адаптер слушает", {
    bridge_id: config.bridgeId,
    port: config.port,
    writes: config.writesEnabled,
  });
});
