// Связь станции. Адаптер не ходит на колонки и не считает молчание «выключено».
// online    — свежая успешная проверка (probe), если мост её подтвердил;
// observed  — событие аудита не из admin.* за последние 15 минут;
// unknown   — данных нет;
// unavailable — недоступен сам agent-service (это состояние моста, не станции).

export const OBSERVE_TTL_MS = 15 * 60 * 1000;

const KNOWN_EVENTS = new Set(["voice.asr", "voice.final", "agent.start", "bridge.hello", "bridge.turn"]);

export function isStationActivity(row) {
  if (!row || typeof row !== "object") return false;
  if (typeof row.station_id !== "number" || !Number.isInteger(row.station_id)) return false;
  if (!KNOWN_EVENTS.has(row.event)) return false;
  const ts = Number(row.ts);
  return Number.isFinite(ts) && ts > 0;
}

const JOURNAL_LIMIT = 8;

/**
 * Короткие строки журнала по станции: имя события и время.
 * meta аудита не копируется: там может быть текст фразы или ключ.
 * @returns {Map<number, { event: string, at: string }[]>}
 */
export function journalByStation(rows) {
  const map = new Map();
  const ordered = (Array.isArray(rows) ? rows : []).filter(isStationActivity);
  ordered.sort((a, b) => b.ts - a.ts);
  for (const row of ordered) {
    const list = map.get(row.station_id) ?? [];
    if (list.length >= JOURNAL_LIMIT) continue;
    list.push({ event: row.event, at: new Date(row.ts).toISOString() });
    map.set(row.station_id, list);
  }
  return map;
}

/** @returns {Map<number, { ts: number, event: string }>} */
export function lastActivityByStation(rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isStationActivity(row)) continue;
    const prev = map.get(row.station_id);
    if (!prev || row.ts > prev.ts) map.set(row.station_id, { ts: row.ts, event: row.event });
  }
  return map;
}

/**
 * @param {{ now: number, activity?: { ts: number, event: string }, probe?: { ok?: boolean, at?: number, ttlMs?: number } }} input
 */
export function linkState(input) {
  const probe = input.probe;
  if (probe && probe.ok === true && Number.isFinite(probe.at)) {
    const ttl = Number.isFinite(probe.ttlMs) ? probe.ttlMs : OBSERVE_TTL_MS;
    if (Math.max(0, input.now - probe.at) <= ttl) {
      return { state: "online", source: "probe", at: probe.at };
    }
  }
  const activity = input.activity;
  if (activity && Math.max(0, input.now - activity.ts) <= OBSERVE_TTL_MS) {
    return { state: "observed", source: "audit", at: activity.ts, event: activity.event };
  }
  if (activity) return { state: "unknown", source: "audit", at: activity.ts, event: activity.event };
  return { state: "unknown", source: null, at: null, event: null };
}
