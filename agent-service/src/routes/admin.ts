import { Router, json } from "express";
import { db, audit, deleteSession, type AgentRow, type McpServerRow, type StationRow } from "../db.js";
import { requireAdmin, generateStationKey, hashStationKey } from "../auth.js";
import { CURSOR_RE, realtimeEnabled, serveTurnStream } from '../voice/realtime.js';
import { setSecret, secretNamesOnly, listSecretNames } from "../secrets.js";
import { refreshServer, cachedTools, getServer, listServers } from "../mcp/pool.js";
import { ownerMcpView } from "../mcp/owner-registry.js";
import { config } from "../config.js";
import { ALFRED_MODES, type AlfredMode } from "../alfred/types.js";
import { BRAIN_MODES } from "../brain/modes.js";
import {
  getStationConfig, saveStationConfig, configHistory, stationConfigFromEnv,
  ConfigConflict, ConfigInvalid, type ConfigPatch, type StationConfigSnapshot,
} from "../station-config.js";
import { runAgent } from "../loop/runner.js";
import { executeYandexService, probeYandexStation, stationDeviceIp, testYandexSpeech } from "../lanes/yandex-service.js";
import { runStationPower } from "../station-power.js";
import { getVoiceSettings, getStationVoiceBudget, validVoiceBudget } from '../voice/budget.js';
import { armVoiceProbe, disarmVoiceProbe, normalizeVoiceProbeTrigger, PROBE_MIN_S, PROBE_MAX_S, PROBE_MAX_ATTEMPTS } from '../voice/probe.js';

export const adminRouter = Router();
adminRouter.use(requireAdmin);
adminRouter.use(json({ limit: '4mb' }));
adminRouter.get('/home/status', (_req, res) => {
  res.json({ provider: config.homeProvider });
});

const writeVoiceDefault = db.prepare('UPDATE voice_settings SET default_budget_s = ? WHERE id = 1');
const writeVoiceOverride = db.prepare('UPDATE stations SET voice_budget_s = ? WHERE id = ?');
const onlyField = (body: unknown, key: string) => !!body && typeof body === 'object' && !Array.isArray(body)
  && Object.keys(body).length === 1 && Object.hasOwn(body, key);
const stationId = (id: string) => /^[1-9]\d{0,14}$/.test(id) ? Number(id) : 0;

adminRouter.get('/voice-settings', (_req, res) => { res.json(getVoiceSettings()); });
adminRouter.patch('/voice-settings', (req, res) => {
  const value = req.body?.default_budget_s;
  if (!onlyField(req.body, 'default_budget_s') || !validVoiceBudget(value)) {
    res.status(400).json({ error: 'default_budget_s must be an integer within the allowed range' }); return;
  }
  writeVoiceDefault.run(value);
  audit('admin.voice_settings', { default_budget_s: value });
  res.json(getVoiceSettings());
});

adminRouter.get('/stations/:id/voice-budget', (req, res) => {
  const settings = getStationVoiceBudget(stationId(req.params.id));
  if (!settings) { res.sendStatus(404); return; }
  res.json(settings);
});
adminRouter.patch('/stations/:id/voice-budget', (req, res) => {
  const id = stationId(req.params.id);
  const value = req.body?.override_s;
  if (!onlyField(req.body, 'override_s') || (value !== null && !validVoiceBudget(value))) {
    res.status(400).json({ error: 'override_s must be null or an integer within the allowed range' }); return;
  }
  if (!writeVoiceOverride.run(value, id).changes) { res.sendStatus(404); return; }
  audit('admin.station.voice_budget', { override_s: value }, id);
  res.json(getStationVoiceBudget(id));
});

adminRouter.patch('/stations/:id/voice-delay-probe', (req, res) => {
  const id = stationId(req.params.id);
  if (!getStationVoiceBudget(id)) { res.sendStatus(404); return; }
  const { delays_s: delays, trigger } = req.body ?? {};
  if (onlyField(req.body, 'delays_s') && delays === null) {
    disarmVoiceProbe(id);
    audit('admin.station.voice_probe_disarmed', undefined, id);
    res.sendStatus(204); return;
  }
  if (Object.keys(req.body ?? {}).length !== 2 || !Array.isArray(delays) || delays.length < 1 || delays.length > PROBE_MAX_ATTEMPTS
    || delays.some(n => !Number.isInteger(n) || n < PROBE_MIN_S || n > PROBE_MAX_S)
    || typeof trigger !== 'string' || trigger.length > 160 || !/[\p{L}\p{N}]/u.test(normalizeVoiceProbeTrigger(trigger))) {
    res.status(400).json({ error: 'send {delays_s: integer[1..40] (each 8..30), trigger: string} or {delays_s:null}' }); return;
  }
  const sequence = armVoiceProbe(id, delays, trigger.trim());
  audit('admin.station.voice_probe_armed', { sequence_id: sequence.sequence_id, delays_s: delays }, id);
  res.json(sequence);
});

const qTurnStation = db.prepare('SELECT 1 FROM stations WHERE id = ?');
adminRouter.get('/stations/:id/turn-stream', (req, res) => {
  if (!realtimeEnabled()) { res.sendStatus(404); return; }
  const station = Number(req.params.id);
  if (!/^[1-9]\d{0,9}$/.test(req.params.id) || station > 2_147_483_647 || !qTurnStation.get(station)) {
    res.sendStatus(404); return;
  }
  const cursor = req.get('Last-Event-ID');
  if (cursor !== undefined && (!CURSOR_RE.test(cursor) || !Number.isSafeInteger(Number(cursor.split('.').at(-1))))) { res.sendStatus(400); return; }
  serveTurnStream(station, cursor, res);
});

/** File mode MCP (ЭТАП 2): файл — канонический источник, DB/admin — read-only. */
function mcpFileMode(): boolean {
  return config.mcpEnabled && !!config.mcpServersFile;
}
function mcpFileModeConflict(res: import("express").Response): void {
  res.status(409).json({
    error: {
      message: `MCP file mode активен: серверы управляются файлом ${config.mcpServersFile}; /admin/mcp — только чтение`,
      type: "conflict",
    },
  });
}

const AGENT_FIELDS = [
  "slug", "system_prompt", "model", "fallback_model", "tools_enabled",
  "max_rounds", "budget_ms", "max_tokens", "memory_turns", "memory_ttl_s",
] as const;

function parseAgentBody(body: any, partial: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of AGENT_FIELDS) {
    if (body[f] === undefined) {
      if (!partial && (f === "slug" || f === "model")) throw new Error(`missing field: ${f}`);
      continue;
    }
    if (f === "slug" && !/^[a-z0-9][a-z0-9_-]{1,60}$/.test(body[f])) throw new Error("bad slug");
    if (f === "tools_enabled") {
      const v = body[f];
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error("tools_enabled must be string[]");
      out[f] = JSON.stringify(v);
    } else if (["max_rounds", "budget_ms", "max_tokens", "memory_turns", "memory_ttl_s"].includes(f)) {
      out[f] = Math.max(1, Math.min(100000, Number(body[f])));
    } else {
      out[f] = String(body[f]);
    }
  }
  return out;
}

// ---------- agents ----------
adminRouter.get("/agents", (_req, res) => {
  const agents = db.prepare("SELECT * FROM agents ORDER BY id").all() as AgentRow[];
  const stations = db.prepare("SELECT agent_id, COUNT(*) c FROM stations GROUP BY agent_id").all() as { agent_id: number; c: number }[];
  const bound = new Map(stations.map((s) => [s.agent_id, s.c]));
  res.json(agents.map((a) => ({ ...a, tools_enabled: JSON.parse(a.tools_enabled), stations_bound: bound.get(a.id) ?? 0 })));
});

adminRouter.post("/agents", (req, res) => {
  try {
    const fields = parseAgentBody(req.body ?? {}, false);
    const t = Date.now();
    const r = db.prepare(
      `INSERT INTO agents (slug, system_prompt, model, fallback_model, tools_enabled, max_rounds, budget_ms, max_tokens, memory_turns, memory_ttl_s, version, created_at, updated_at)
       VALUES (@slug, @system_prompt, @model, @fallback_model, @tools_enabled, @max_rounds, @budget_ms, @max_tokens, @memory_turns, @memory_ttl_s, 1, ${t}, ${t})`
    ).run({
      system_prompt: "",
      fallback_model: null,
      tools_enabled: "[]",
      max_rounds: 3,
      budget_ms: 6000,
      max_tokens: 250,
      memory_turns: 6,
      memory_ttl_s: 300,
      ...fields,
    });
    audit("admin.agent.create", { id: r.lastInsertRowid, slug: fields.slug });
    res.status(201).json(db.prepare("SELECT * FROM agents WHERE id = ?").get(r.lastInsertRowid));
  } catch (e) {
    res.status(400).json({ error: { message: String(e).slice(0, 300), type: "bad_request" } });
  }
});

function loadAgent(req: any): AgentRow | undefined {
  return db.prepare("SELECT * FROM agents WHERE id = ?").get(Number(req.params.id)) as AgentRow | undefined;
}

adminRouter.get("/agents/:id", (req, res) => {
  const a = loadAgent(req);
  if (!a) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  res.json({ ...a, tools_enabled: JSON.parse(a.tools_enabled) });
});

adminRouter.patch("/agents/:id", (req, res) => {
  const a = loadAgent(req);
  if (!a) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  const ifMatch = req.headers["if-match"];
  if (ifMatch !== undefined && Number(ifMatch) !== a.version) {
    return res.status(409).json({ error: { message: `version mismatch: have ${a.version}`, type: "conflict", version: a.version } });
  }
  try {
    const fields = parseAgentBody(req.body ?? {}, true);
    if (Object.keys(fields).length === 0) throw new Error("no fields to update");
    const sets = Object.keys(fields).map((k) => `${k} = @${k}`).join(", ");
    db.prepare(`UPDATE agents SET ${sets}, version = version + 1, updated_at = ${Date.now()} WHERE id = @id`)
      .run({ ...fields, id: a.id });
    audit("admin.agent.patch", { id: a.id, fields: Object.keys(fields) });
    res.json(db.prepare("SELECT * FROM agents WHERE id = ?").get(a.id));
  } catch (e) {
    res.status(400).json({ error: { message: String(e).slice(0, 300), type: "bad_request" } });
  }
});

adminRouter.delete("/agents/:id", (req, res) => {
  const a = loadAgent(req);
  if (!a) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  db.prepare("UPDATE stations SET agent_id = NULL WHERE agent_id = ?").run(a.id);
  db.prepare("DELETE FROM agents WHERE id = ?").run(a.id);
  audit("admin.agent.delete", { id: a.id, slug: a.slug });
  res.json({ deleted: a.id });
});

// ---------- agent test (SSE) ----------
adminRouter.post("/agents/:id/test", async (req, res) => {
  const a = loadAgent(req);
  if (!a) return res.status(404).json({ error: { message: "not found", type: "not_found" } });

  // Необязательный контекст колонки: подставит {{room}}/{{station_name}} как для
  // реального запроса с колонки (и то же время/дату). Не задан/null — «без колонки».
  let station: StationRow | null = null;
  if (req.body?.station_id !== undefined && req.body?.station_id !== null) {
    const sid = Number(req.body?.station_id);
    station = (db.prepare("SELECT * FROM stations WHERE id = ?").get(sid) as StationRow | undefined) ?? null;
    if (!station) {
      return res.status(400).json({ error: { message: `station not found: ${req.body?.station_id}`, type: "bad_request" } });
    }
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  const prompt = String(req.body?.prompt ?? "Сколько сейчас времени?");
  const t0 = Date.now();
  try {
    const result = await runAgent({
      agent: a,
      station,
      messages: [{ role: "user", content: prompt }],
      sessionKey: `test:${a.id}:${Date.now()}`,
      voice: req.body?.voice !== false,
      events: {
        onRound: (n) => send("round", { n }),
        onToolCall: (e) => send("tool_call", e),
        onDelta: (text) => send("delta", { text }),
        onFallback: (from, to) => send("fallback", { from, to }),
      },
    });
    send("done", {
      ms_total: result.msTotal,
      rounds: result.rounds,
      fallback_used: result.fallbackUsed,
      overhead_ms: result.overheadMs,
      finish: result.finish,
      chars: result.content.length,
      elapsed_ms: Date.now() - t0,
    });
  } catch (e) {
    send("error", { message: String(e).slice(0, 300) });
  }
  res.end();
});

// ---------- MCP servers ----------
function parseMcpBody(body: any, partial: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const name = body.name;
  if (name !== undefined) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{1,40}$/.test(name)) throw new Error("bad name (used as tool prefix)");
    out.name = name;
  } else if (!partial) throw new Error("missing field: name");
  const transport = body.transport;
  if (transport !== undefined) {
    if (!["http", "sse", "stdio"].includes(transport)) throw new Error("transport must be http|sse|stdio");
    out.transport = transport;
  } else if (!partial) throw new Error("missing field: transport");
  if (body.url !== undefined) out.url = body.url ? String(body.url) : null;
  if (body.cmd !== undefined) out.cmd = body.cmd ? String(body.cmd) : null;
  if (body.secret_refs !== undefined) {
    if (!Array.isArray(body.secret_refs) || body.secret_refs.some((x: unknown) => typeof x !== "string"))
      throw new Error("secret_refs must be string[]");
    out.secret_refs = JSON.stringify(body.secret_refs);
  }
  if (body.enabled !== undefined) out.enabled = body.enabled ? 1 : 0;
  if (body.timeout_ms !== undefined) out.timeout_ms = Math.max(200, Math.min(30000, Number(body.timeout_ms)));
  return out;
}

adminRouter.get("/mcp", (_req, res) => {
  res.json(listServers().map((s: McpServerRow) => ({
    ...s,
    secret_refs: JSON.parse(s.secret_refs),
    tools: s.tools_cache ? cachedTools(s).length : 0,
  })));
});

// Диагностика file mode: версия/статус серверов/имена tools/omitted —
// read-only, без значений env и секретов.
adminRouter.get("/mcp/owner", (_req, res) => {
  res.json(ownerMcpView());
});

adminRouter.post("/mcp", (req, res) => {
  if (mcpFileMode()) return mcpFileModeConflict(res);
  try {
    const fields = parseMcpBody(req.body ?? {}, false);
    const r = db.prepare(
      `INSERT INTO mcp_servers (name, transport, url, cmd, secret_refs, enabled, timeout_ms, status)
       VALUES (@name, @transport, @url, @cmd, @secret_refs, @enabled, @timeout_ms, 'unknown')`
    ).run({ url: null, cmd: null, secret_refs: "[]", enabled: 1, timeout_ms: 2500, ...fields });
    audit("admin.mcp.create", { id: r.lastInsertRowid, name: fields.name });
    res.status(201).json(getServer(Number(r.lastInsertRowid)));
  } catch (e) {
    res.status(400).json({ error: { message: String(e).slice(0, 300), type: "bad_request" } });
  }
});

adminRouter.patch("/mcp/:id", (req, res) => {
  if (mcpFileMode()) return mcpFileModeConflict(res);
  const s = getServer(Number(req.params.id));
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  try {
    const fields = parseMcpBody(req.body ?? {}, true);
    if (Object.keys(fields).length === 0) throw new Error("no fields");
    const sets = Object.keys(fields).map((k) => `${k} = @${k}`).join(", ");
    db.prepare(`UPDATE mcp_servers SET ${sets} WHERE id = @id`).run({ ...fields, id: s.id });
    res.json(getServer(s.id));
  } catch (e) {
    res.status(400).json({ error: { message: String(e).slice(0, 300), type: "bad_request" } });
  }
});

adminRouter.delete("/mcp/:id", (req, res) => {
  if (mcpFileMode()) return mcpFileModeConflict(res);
  const s = getServer(Number(req.params.id));
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(s.id);
  audit("admin.mcp.delete", { id: s.id, name: s.name });
  res.json({ deleted: s.id });
});

adminRouter.post("/mcp/:id/refresh", async (req, res) => {
  if (mcpFileMode()) return mcpFileModeConflict(res);
  try {
    const tools = await refreshServer(Number(req.params.id));
    res.json({ status: "ok", tools: tools.length });
  } catch (e) {
    res.status(502).json({ error: { message: String(e).slice(0, 300), type: "mcp_error" } });
  }
});

adminRouter.get("/mcp/:id/tools", (req, res) => {
  const s = getServer(Number(req.params.id));
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  res.json({ server: s.name, status: s.status, tools: cachedTools(s) });
});

adminRouter.put("/mcp/:id/secrets", (req, res) => {
  const s = getServer(Number(req.params.id));
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  const entries = req.body?.secrets;
  if (!Array.isArray(entries)) return res.status(400).json({ error: { message: "body: {secrets:[{name,value}]}", type: "bad_request" } });
  try {
    for (const e of entries) {
      if (!e || typeof e.name !== "string" || typeof e.value !== "string") throw new Error("each secret needs name+value");
      setSecret(e.name, e.value);
    }
  } catch (err) {
    return res.status(400).json({ error: { message: String(err).slice(0, 300), type: "bad_request" } });
  }
  audit("admin.mcp.secrets", { id: s.id, names: entries.map((e: any) => e.name) });
  const refs = JSON.parse(s.secret_refs) as string[];
  res.json({ secrets: secretNamesOnly(refs.length ? refs : listSecretNames()) });
});

adminRouter.get("/mcp/:id/secrets", (req, res) => {
  const s = getServer(Number(req.params.id));
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  res.json({ secrets: secretNamesOnly(JSON.parse(s.secret_refs)) });
});

// ---------- stations ----------
/** Человекочитаемая метка колонки (name/room): без управляющих символов, ≤60 симв. */
function cleanStationLabel(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  const s = String(v ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 60);
  return s || null; // пустая строка очищает значение (NULL в БД)
}

adminRouter.get("/stations", (_req, res) => {
  const rows = db.prepare(`
    SELECT s.id, s.device, s.agent_id, s.name, s.room, s.alfred_mode, s.brain, s.created_at,
           a.slug AS agent_slug, s.key_hash IS NOT NULL AS has_key
    FROM stations s LEFT JOIN agents a ON a.id = s.agent_id ORDER BY s.id
  `).all() as any[];
  res.json(rows);
});

// ID must already exist in agent-service. No raw target, URL or free-form tool calls.
adminRouter.get("/stations/:id/local-control", async (req, res, next) => {
  const station = loadStation(req);
  if (!station || !stationDeviceIp(station.device)) return res.status(404).json({ error: "Колонка не найдена" });
  try {
    res.json(await probeYandexStation(station));
  } catch (e) { next(e); }
});

// Две фиксированные команды питания. Тело не читается: действие только в пути.
adminRouter.post("/stations/:id/reboot", async (req, res, next) => {
  await stationPower(req, res, next, "reboot");
});

adminRouter.post("/stations/:id/restart-bridge", async (req, res, next) => {
  await stationPower(req, res, next, "restart-bridge");
});

async function stationPower(req: any, res: any, next: any, action: "reboot" | "restart-bridge") {
  const station = loadStation(req);
  if (!station) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  try {
    const result = await runStationPower(station.device, action);
    audit("admin.station.power", { id: station.id, action, ok: result.ok });
    if (!result.ok) return res.status(502).json({ ok: false, error: { message: "колонка не подтвердила команду", type: "upstream" } });
    return res.json({ ok: true, action });
  } catch (e) { return next(e); }
}

adminRouter.post("/stations/:id/local-control", async (req, res, next) => {
  const station = loadStation(req);
  if (!station || !stationDeviceIp(station.device)) return res.status(404).json({ error: "Колонка не найдена" });
  const { action, value } = req.body ?? {};
  if (action === "speech.test" && Object.keys(req.body).length === 1) {
    try {
      const outcome = await testYandexSpeech(station);
      audit("admin.station.local_speech_test", { id: station.id, outcome });
      return outcome === "unconfirmed" ? res.status(202).json({ ok: true, outcome })
        : res.status(502).json({ ok: false, error: "Колонка не подтвердила доступ для отправки теста" });
    } catch (e) { return next(e); }
  }
  if (action !== "volume.set" || typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100 || value % 10 || Object.keys(req.body).length !== 2) {
    return res.status(400).json({ error: "Разрешена только громкость 0–100 с шагом 10" });
  }
  try {
    const result = await executeYandexService(station, "volume.set", { level: value });
    const ok = result.outcome === "executed" || result.outcome === "no_op";
    audit("admin.station.local_volume", { id: station.id, outcome: result.outcome });
    res.status(ok ? 200 : 502).json({ ok, volume: ok ? result.volume : null, ...(ok ? {} : { error: result.text }) });
  } catch (e) { next(e); }
});

adminRouter.post("/stations", (req, res) => {
  const device = String(req.body?.device ?? "").trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,60}$/.test(device)) {
    return res.status(400).json({ error: { message: "bad device id", type: "bad_request" } });
  }
  const name = cleanStationLabel(req.body?.name);
  const room = cleanStationLabel(req.body?.room);
  try {
    const t = Date.now();
    const r = db.prepare("INSERT INTO stations (device, agent_id, name, room, created_at, updated_at) VALUES (?,?,?,?,?,?)")
      .run(device, req.body?.agent_id ? Number(req.body.agent_id) : null, name ?? null, room ?? null, t, t);
    audit("admin.station.create", { id: r.lastInsertRowid, device });
    res.status(201).json(db.prepare("SELECT id, device, agent_id, name, room, created_at FROM stations WHERE id = ?").get(r.lastInsertRowid));
  } catch (e) {
    res.status(400).json({ error: { message: String(e).slice(0, 300), type: "bad_request" } });
  }
});

// Допустимые режимы — единый источник ALFRED_MODES (alfred/types.ts),
// тот же список использует нормализация при старте (db.ts).
const ALFRED_MODES_SET = new Set<string>(ALFRED_MODES);
// Мозг станции — единый источник BRAIN_MODES (brain/modes.ts): 'legacy' —
// прежний раннер, 'openclaw' — Gateway. По умолчанию/откат — legacy.
const BRAIN_MODES_SET = new Set<string>(BRAIN_MODES);

// Имя/комната колонки — источник чипов {{station_name}} / {{room}} в промпте агента.
// alfred_mode — opt-in быстрого NLU-пути (off|shadow|dry_run|live). live —
// ограниченное реальное выполнение (allowlist станций/устройств в env сервиса).
adminRouter.patch("/stations/:id", (req, res) => {
  const s = loadStation(req);
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  const name = cleanStationLabel(req.body?.name);
  const room = cleanStationLabel(req.body?.room);
  const alfredMode = req.body?.alfred_mode === undefined ? undefined : String(req.body.alfred_mode);
  if (alfredMode !== undefined && !ALFRED_MODES_SET.has(alfredMode)) {
    return res.status(400).json({ error: { message: `alfred_mode: ${ALFRED_MODES.join("|")}`, type: "bad_request" } });
  }
  const brain = req.body?.brain === undefined ? undefined : String(req.body.brain);
  if (brain !== undefined && !BRAIN_MODES_SET.has(brain)) {
    return res.status(400).json({ error: { message: `brain: ${BRAIN_MODES.join("|")}`, type: "bad_request" } });
  }
  if (name === undefined && room === undefined && alfredMode === undefined && brain === undefined) {
    return res.status(400).json({ error: { message: "fields: name, room, alfred_mode, brain", type: "bad_request" } });
  }
  const sets: string[] = [];
  const params: Record<string, unknown> = { id: s.id, updated: Date.now() };
  if (name !== undefined) { sets.push("name = @name"); params.name = name; } // "" или null → очищает
  if (room !== undefined) { sets.push("room = @room"); params.room = room; }
  if (alfredMode !== undefined) { sets.push("alfred_mode = @alfred_mode"); params.alfred_mode = alfredMode; }
  if (brain !== undefined) { sets.push("brain = @brain"); params.brain = brain; }
  db.prepare(`UPDATE stations SET ${sets.join(", ")}, updated_at = @updated WHERE id = @id`).run(params);
  audit("admin.station.patch", { id: s.id, fields: [name !== undefined && "name", room !== undefined && "room", alfredMode !== undefined && "alfred_mode", brain !== undefined && "brain"].filter(Boolean) });
  res.json({ station: s.id, device: s.device, name: name ?? s.name, room: room ?? s.room, alfred_mode: alfredMode ?? s.alfred_mode, brain: brain ?? s.brain });
});

// Настройки станции из панели: весь набор целиком + base_version.
// Совпала версия — пишем ревизию одной транзакцией. Нет — 409 и ничего
// не меняется. Команд устройствам сохранение не шлёт. Ответ — фактическая
// конфигурация, перечитанная после записи.
function authorOf(req: any): string {
  const a = String(req.headers["x-panel-actor"] ?? "").replace(/[^\p{L}\p{N} .@_-]/gu, "").trim().slice(0, 80);
  return a || "panel";
}

function patchOf(body: any, current: StationConfigSnapshot): ConfigPatch {
  const b = body?.config ?? body ?? {};
  const list = (v: unknown, fallback: string[]): string[] =>
    Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim()).filter(Boolean))] : fallback;
  return {
    classifier: typeof b.classifier === "boolean" ? b.classifier : current.classifier,
    yandexService: typeof b.yandex_service === "boolean" ? b.yandex_service : current.yandexService,
    alfredMode: (typeof b.alfred_mode === "string" ? b.alfred_mode : current.alfredMode) as AlfredMode,
    liveEnabled: typeof b.live_enabled === "boolean" ? b.live_enabled : current.liveEnabled,
    liveDevices: list(b.live_devices, current.liveDevices),
    mcpServers: list(b.mcp_servers, current.mcpServers),
    brain: typeof b.brain === "string" ? b.brain : current.brain,
  };
}

function publicConfig(s: StationConfigSnapshot) {
  return {
    config_version: s.configVersion,
    classifier: s.classifier,
    yandex_service: s.yandexService,
    alfred_mode: s.alfredMode,
    live_enabled: s.liveEnabled,
    live_devices: s.liveDevices,
    mcp_servers: s.mcpServers,
    brain: s.brain,
    // «Запрошено» и «фактически»: live запрошен, но гейт выключен или список пуст.
    applied: {
      classifier: s.classifier,
      yandex_service: s.classifier && s.yandexService,
      live: s.alfredMode === "live" && s.liveEnabled && s.liveDevices.length > 0,
    },
    source: stationConfigFromEnv() ? "env" : "sqlite",
  };
}

adminRouter.get("/stations/:id/config", (req, res) => {
  const s = loadStation(req);
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  res.json({ station: s.id, device: s.device, config: publicConfig(getStationConfig(s)), history: configHistory(s.id, 15) });
});

adminRouter.put("/stations/:id/config", (req, res) => {
  const s = loadStation(req);
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  const base = Number(req.body?.base_version);
  if (!Number.isInteger(base)) {
    return res.status(400).json({ error: { message: "base_version: целое число", type: "bad_request" } });
  }
  const current = getStationConfig(s);
  const known = Array.isArray(req.body?.known_devices) ? req.body.known_devices.map((x: unknown) => String(x)) : undefined;
  const bridge = typeof req.body?.bridge === "boolean" ? req.body.bridge : undefined;
  try {
    const saved = saveStationConfig(s, patchOf(req.body, current), base, authorOf(req), { knownDevices: known, bridge });
    // Успех только после обратного чтения фактической конфигурации.
    const fresh = getStationConfig(db.prepare("SELECT * FROM stations WHERE id = ?").get(s.id) as StationRow);
    if (fresh.configVersion !== saved.configVersion) {
      return res.status(500).json({ error: { message: "ревизия не подтвердилась чтением", type: "readback_failed" } });
    }
    res.json({ station: s.id, config: publicConfig(fresh) });
  } catch (e) {
    if (e instanceof ConfigConflict) {
      return res.status(409).json({ error: { message: "настройки изменились, пока форма была открыта", type: "conflict" }, config: publicConfig(e.current) });
    }
    if (e instanceof ConfigInvalid) {
      return res.status(400).json({ error: { message: e.message, type: "bad_request" } });
    }
    throw e;
  }
});

// Откат: содержимое ревизии N становится новой ревизией (история не переписывается).
adminRouter.post("/stations/:id/config/rollback", (req, res) => {
  const s = loadStation(req);
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  const to = Number(req.body?.version);
  const base = Number(req.body?.base_version);
  const rev = configHistory(s.id, 50).find((r) => r.version === to);
  if (!rev || !Number.isInteger(base)) {
    return res.status(400).json({ error: { message: "version и base_version обязательны", type: "bad_request" } });
  }
  const p = rev.snapshot;
  try {
    const saved = saveStationConfig(s, {
      classifier: p.classifier, yandexService: p.yandexService, alfredMode: p.alfredMode,
      liveEnabled: p.liveEnabled, liveDevices: p.liveDevices, mcpServers: p.mcpServers, brain: p.brain,
    }, base, `${authorOf(req)}: откат к ${to}`);
    const fresh = getStationConfig(db.prepare("SELECT * FROM stations WHERE id = ?").get(s.id) as StationRow);
    res.json({ station: s.id, rolled_back_to: to, config: publicConfig(fresh.configVersion === saved.configVersion ? fresh : saved) });
  } catch (e) {
    if (e instanceof ConfigConflict) {
      return res.status(409).json({ error: { message: "настройки изменились, пока форма была открыта", type: "conflict" }, config: publicConfig(e.current) });
    }
    if (e instanceof ConfigInvalid) return res.status(400).json({ error: { message: e.message, type: "bad_request" } });
    throw e;
  }
});

function loadStation(req: any): StationRow | undefined {
  return db.prepare("SELECT * FROM stations WHERE id = ?").get(Number(req.params.id)) as StationRow | undefined;
}

adminRouter.get("/stations/:id/agent", (req, res) => {
  const s = loadStation(req);
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  const agent = s.agent_id ? db.prepare("SELECT id, slug, model FROM agents WHERE id = ?").get(s.agent_id) : null;
  res.json({ station: s.id, device: s.device, name: s.name, room: s.room, agent });
});

adminRouter.put("/stations/:id/agent", (req, res) => {
  const s = loadStation(req);
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  const agentId = req.body?.agent_id === null ? null : Number(req.body?.agent_id);
  if (agentId !== null && !db.prepare("SELECT id FROM agents WHERE id = ?").get(agentId)) {
    return res.status(404).json({ error: { message: "agent not found", type: "not_found" } });
  }
  db.prepare("UPDATE stations SET agent_id = ?, updated_at = ? WHERE id = ?").run(agentId, Date.now(), s.id);
  audit("admin.station.bind", { id: s.id, agent_id: agentId });
  res.json({ station: s.id, agent_id: agentId });
});

adminRouter.post("/stations/:id/key", (req, res) => {
  const s = loadStation(req);
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  const key = generateStationKey(s.device);
  db.prepare("UPDATE stations SET key_hash = ?, updated_at = ? WHERE id = ?")
    .run(hashStationKey(key), Date.now(), s.id);
  audit("admin.station.key", { id: s.id });
  res.json({ key, note: "shown once" });
});

// Отзыв ключа колонки: key_hash → NULL, прежний sk-station-* перестаёт проходить авторизацию. Идемпотентно.
adminRouter.delete("/stations/:id/key", (req, res) => {
  const s = loadStation(req);
  if (!s) return res.status(404).json({ error: { message: "not found", type: "not_found" } });
  const had = s.key_hash !== null;
  db.prepare("UPDATE stations SET key_hash = NULL, updated_at = ? WHERE id = ?").run(Date.now(), s.id);
  audit("admin.station.key.revoke", { id: s.id, had_key: had });
  res.json({ ok: true, station: s.id, revoked: had });
});

// ---------- sessions ----------
adminRouter.delete("/sessions/:station", (req, res) => {
  const ok = deleteSession(req.params.station);
  res.json({ station: req.params.station, deleted: ok });
});

// ---------- audit ----------
adminRouter.get("/audit", (req, res) => {
  const limit = Math.min(200, Number(req.query.limit ?? 50));
  const rows = db.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT ?").all(limit);
  res.json(rows);
});
