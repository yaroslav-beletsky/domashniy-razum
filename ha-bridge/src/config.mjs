import fs from "node:fs";
import { agentBaseUrl } from "./allow.mjs";
import { subnetOf } from "./net.mjs";

const CIPHERS = [
  "TLS_AES_256_GCM_SHA384",
  "TLS_CHACHA20_POLY1305_SHA256",
  "TLS_AES_128_GCM_SHA256",
  "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES256-GCM-SHA384",
  "ECDHE-ECDSA-AES128-GCM-SHA256",
  "ECDHE-RSA-AES128-GCM-SHA256",
].join(":");

export function loadConfig(env = process.env) {
  const haToken = readSecret(env.HA_BRIDGE_TOKEN, env.HA_BRIDGE_TOKEN_FILE);
  const agentToken = readSecret(env.AGENT_ADMIN_TOKEN, env.AGENT_ADMIN_TOKEN_FILE);
  const subnet = subnetOf(env.STATIONS_LAN_SUBNET || "192.168.88");
  const allow = String(env.AGENT_HOST_ALLOW || "").split(",").map((item) => item.trim()).filter(Boolean);
  const agent = agentBaseUrl(env.AGENT_BASE_URL || "http://agent-service:4101", allow);
  const tls = readTls(env);
  const voiceToken = readSecret(undefined, env.HA_BRIDGE_PANEL_VOICE_TOKEN_FILE);
  const voiceSocket = env.HA_BRIDGE_PANEL_SOCKET || "";
  const panelVoice = /^\/[\w./-]+\.sock$/.test(voiceSocket) && /^[A-Za-z0-9_-]{32,128}$/.test(voiceToken) &&
    voiceToken !== haToken && voiceToken !== agentToken ? { socketPath: voiceSocket, token: voiceToken } : null;
  return {
    bridgeId: (env.HA_BRIDGE_ID || "station-llm").slice(0, 64),
    host: env.HA_BRIDGE_HOST || "0.0.0.0",
    port: Number(env.HA_BRIDGE_PORT || 4120),
    haToken,
    agentToken,
    agentBaseUrl: agent,
    agentAllow: allow,
    writesEnabled: env.HA_BRIDGE_WRITES === "1",
    scopes: String(env.HA_BRIDGE_SCOPES || "").split(",").map((item) => item.trim()).filter(Boolean),
    turnStations: String(env.HA_BRIDGE_TURN_STATIONS || '').split(',').map((item) => item.trim()).filter(Boolean),
    subnet,
    tls,
    panelVoice,
    ciphers: CIPHERS,
  };
}

function readTls(env) {
  const cert = env.HA_BRIDGE_TLS_CERT || "";
  const key = env.HA_BRIDGE_TLS_KEY || "";
  if (!cert || !key) return null;
  return { cert, key };
}

function readSecret(inline, file) {
  if (file) {
    try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; }
  }
  return inline ? String(inline).trim() : "";
}

export function configProblems(config) {
  const problems = [];
  if (!config.haToken || config.haToken.length < 16) problems.push("HA_BRIDGE_TOKEN");
  if (!config.agentToken) problems.push("AGENT_ADMIN_TOKEN");
  if (!config.subnet) problems.push("STATIONS_LAN_SUBNET");
  if (!config.agentBaseUrl) problems.push("AGENT_BASE_URL");
  if (!config.tls) problems.push("HA_BRIDGE_TLS_CERT");
  return problems;
}

/** Сертификат и ключ читаются при старте. Битый файл — понятная ошибка, не трасса. */
export function readTlsMaterial(tls) {
  try {
    return {
      cert: fs.readFileSync(tls.cert),
      key: fs.readFileSync(tls.key),
    };
  } catch {
    return null;
  }
}
