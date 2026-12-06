import { stationId } from "./allow.mjs";
import { normalizeStationAddress } from "./net.mjs";

const MAX_AGE_MS = 15 * 60_000;
const MAX_ROWS = 5;
// Only voice.final emitted by auditVoiceTurn in the verified agent image.
const ROUTES = new Set(["alfred", "lanes", "lane yandex", "yandex_service", "home", "refused", "openclaw", "legacy_fallback"]);
const CREDENTIAL = /(?:\b(?:Bearer|OAuth)\s+\S+|(?<![\p{L}\p{N}_])(?:authorization|x-api-key|cookie|set-cookie|token|key|password|secret|пароль|токен|секрет|ключ)\s*[:=]|\bsk-[\w.*-]+|\by0_[\w*-]+|\bAQAAA[\w*-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN [^-]+-----)/iu;

export function dialogueTarget(value, subnet) {
  if (!subnet || typeof value !== "string") return null;
  const [rawId, device, extra] = value.split(":");
  const id = stationId(rawId);
  if (id === null || extra !== undefined || !device || normalizeStationAddress(device, subnet).device !== device) return null;
  return { id, device };
}

function safeText(value, limit, secrets) {
  if (typeof value !== "string") return null;
  const text = value.normalize("NFKC").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim();
  if (!text || /\[redacted\]|\b(?:jwt|Bearer|OAuth)\*{3}/i.test(text) || CREDENTIAL.test(text)
      || secrets.some((s) => s && (value.includes(s) || text.includes(s.normalize("NFKC"))))) return null;
  if (/\p{Cs}/u.test(text)) return null;
  return [...text].slice(0, limit).join("") || null;
}

/** Never join ASR and output: helper rows have no causal identifier. */
export function dialogueSnapshot(rows, station, now, secrets = []) {
  const heard = [];
  const speech = [];
  const recent = rows.filter((row) => row?.station_id === station.id
    && (row.event === "voice.asr" || row.event === "voice.final")
    && Number.isSafeInteger(row.id) && row.id > 0
    && Number.isSafeInteger(row.ts) && row.ts > 0 && row.ts <= now && row.ts >= now - MAX_AGE_MS)
    .sort((a, b) => b.id - a.id);
  for (const row of recent) {
    const output = row.event === "voice.final";
    const list = output ? speech : heard;
    if (list.length >= MAX_ROWS || typeof row.meta !== "string" || row.meta.length > 4000) continue;
    let meta;
    try { meta = JSON.parse(row.meta); } catch { continue; }
    // Legacy runner stamps traceId, including the admin-run simulation on the same station.
    // Exclude the whole family instead of publishing test prompts as speech.
    if (!meta || typeof meta !== "object" || Array.isArray(meta) || meta.station !== station.device
      || Object.hasOwn(meta, "traceId") || Object.hasOwn(meta, "truncated")
      || (output && !ROUTES.has(meta.route))) continue;
    const text = safeText(meta.text, output ? 1000 : 300, secrets);
    if (text !== null) list.push({ ts_ms: row.ts, text });
  }
  return { station_id: station.id, source: "voice_audit", heard, speech, openclaw_final: null };
}
