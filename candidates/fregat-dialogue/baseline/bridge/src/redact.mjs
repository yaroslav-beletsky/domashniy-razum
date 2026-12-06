// Секреты в логах и ответах не появляются. Список имён полей и шаблоны значений.

const SECRET_KEYS = new Set([
  "authorization",
  "token",
  "ha_token",
  "hatoken",
  "agent_admin_token",
  "agentadmintoken",
  "admin_token",
  "admintoken",
  "key",
  "key_hash",
  "api_key",
  "apikey",
  "password",
  "secret",
  "cookie",
  "set-cookie",
  "system_prompt",
  "systemprompt",
  "prompt",
  "tools_enabled",
  "meta",
]);

const SECRET_VALUE = /(?:Bearer\s+\S+|sk-station-[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,})/g;

export function redactText(value) {
  return String(value ?? "").replace(SECRET_VALUE, "[redacted]");
}

/** Глубокая копия без секретных полей. Значения, похожие на ключи, тоже затираются. */
export function redact(value, depth = 0) {
  if (depth > 8) return null;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEYS.has(key) || SECRET_KEYS.has(key.toLowerCase())) continue;
      out[key] = redact(item, depth + 1);
    }
    return out;
  }
  if (typeof value === "string") return redactText(value);
  return value;
}

const SAFE_LOG = /^[\p{L}\p{N} .:_/-]{0,120}$/u;

/** В лог попадает только короткая своя фраза. Текст исключения туда не копируется. */
export function safeLog(value) {
  const text = String(value ?? "");
  return SAFE_LOG.test(text) ? text : "сбой";
}

export function logLine(level, message, extra) {
  const line = {
    ts: new Date().toISOString(),
    level,
    message: safeLog(message).slice(0, 160),
  };
  if (extra && typeof extra === "object") {
    const safe = redact(extra);
    const brief = {};
    for (const [key, item] of Object.entries(safe)) {
      if (typeof item === "number" || typeof item === "boolean") brief[key] = item;
      else if (typeof item === "string" && SAFE_LOG.test(item)) brief[key] = item.slice(0, 80);
    }
    if (Object.keys(brief).length) line.extra = brief;
  }
  console.log(JSON.stringify(line));
}
