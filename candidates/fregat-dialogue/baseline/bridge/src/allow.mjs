// Белые списки того, что адаптер имеет право показать HA и куда имеет право ходить.
// Всё, чего нет в списке, наружу не копируется.

const MODEL_RE = /^[a-z0-9][a-z0-9._/-]{0,80}$/;

export const AUDIT_EVENTS = new Set([
  "voice.asr",
  "voice.final",
  "agent.start",
  "bridge.hello",
  "bridge.turn",
]);

export function allowedModel(value) {
  if (typeof value !== "string") return null;
  const model = value.trim();
  if (!MODEL_RE.test(model)) return null;
  if (/sk-|bearer|token|prompt|secret/i.test(model)) return null;
  return model;
}

export function allowedEvent(value) {
  return AUDIT_EVENTS.has(value) ? value : null;
}

/** Целое 1…2^31−1. Дробь, знак и ведущие нули не проходят. */
export function stationId(value) {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) return null;
    return value;
  }
  if (typeof value !== "string" || !/^[1-9]\d{0,9}$/.test(value)) return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id > 2_147_483_647) return null;
  return id;
}

/** limit аудита: только целое 1…200. Нецелое не превращается в NaN. */
export function auditLimit(value) {
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return null;
  return limit;
}

/**
 * Куда адаптер ходит за admin API. Только http, без пути, пользователя и query.
 * По умолчанию agent-service. Другой host — только имя из явного списка:
 * буквы, цифры, точка и дефис, не IPv4.
 */
const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function allowedHostName(value) {
  const host = String(value ?? "").trim().toLowerCase();
  if (!host || host.length > 253 || !HOST_NAME.test(host)) return null;
  if (ipv4ish(host)) return null;
  return host;
}

function ipv4ish(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

export function agentBaseUrl(value, allow = []) {
  let url;
  try {
    url = new URL(String(value ?? ""));
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  const port = url.port || "80";
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
  const host = allowedHostName(url.hostname);
  if (!host) return null;
  const extra = [];
  for (const item of allow) {
    const name = allowedHostName(item);
    if (name) extra.push(name);
  }
  const allowed = new Set(["agent-service", ...extra]);
  if (!allowed.has(host)) return null;
  return `http://${host}:${port}`;
}
