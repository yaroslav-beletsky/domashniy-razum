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
  const agent = agentBaseUrl(env.AGENT_BASE_URL || "http://agent-service:4100", allow);
  const tls = readTls(env);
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
    dialogueStation: String(env.HA_BRIDGE_DIALOGUE_STATION || "").trim(),
    dialogueToken: readDialogueToken(env.HA_BRIDGE_DIALOGUE_TOKEN_FILE),
    subnet,
    tls,
    ciphers: CIPHERS,
  };
}

function readDialogueToken(file) {
  if (!file || !file.startsWith("/")) return "";
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077)) return "";
    const buf = Buffer.alloc(67);
    const size = fs.readSync(fd, buf, 0, buf.length, 0);
    if (size >= buf.length) return "";
    const text = buf.subarray(0, size).toString("utf8").replace(/\r?\n$/, "");
    return text.length === 64 && /^[0-9a-f]{64}$/.test(text) ? text : "";
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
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
