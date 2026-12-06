// Проекция аудита: не передавать имя произвольного события, текст и meta.
const STAGES = new Map([
  ["voice.asr", "asr"], ["voice.final", "tts"],
  ["agent.start", "agent"], ["agent.final", "agent"], ["agent.run", "agent"],
  ["agent.error", "agent"], ["agent.llm", "llm"], ["llm.empty", "llm"],
  ["agent.tool", "tool"], ["tool.call", "tool"], ["tools.call", "tool"],
  ["bridge.hello", "bridge"], ["bridge.turn", "bridge"],
]);
const PUBLIC_STAGES = new Set(STAGES.values());
const STATES = new Set([
  "started", "running", "completed", "ok", "success", "error", "failed", "timeout", "blocked", "rejected",
  "executed", "unconfirmed", "unavailable", "no_op", "cancelled", "skipped",
]);
const TURN_ID = /^(?:[1-9]\d{0,9}-\d{13}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i;

export function stationEvents(rows, id, after) {
  const selected = rows.filter((row) => row?.station_id === id
    && Number.isSafeInteger(row.id) && row.id > after && STAGES.has(row.event))
    .sort((a, b) => a.id - b.id);
  return {
    cursor: selected.at(-1)?.id ?? after,
    events: selected.map((row) => {
      let meta = row.meta;
      if (typeof meta === "string") {
        try { meta = JSON.parse(meta); } catch { meta = null; }
      }
      const duration = meta?.duration_ms ?? meta?.ms;
      const state = meta?.state ?? meta?.outcome;
      const turn = meta?.turn_id ?? meta?.traceId;
      return {
        stage: PUBLIC_STAGES.has(meta?.stage) ? meta.stage : STAGES.get(row.event),
        state: STATES.has(state) ? state : row.event === "agent.start" ? "started"
          : row.event === "agent.error" || meta?.ok === false ? "error"
            : meta?.started === true ? "started" : "completed",
        duration_ms: Number.isSafeInteger(duration) && duration >= 0 ? duration : null,
        turn_id: typeof turn === "string" && TURN_ID.test(turn) ? turn : null,
      };
    }),
  };
}
