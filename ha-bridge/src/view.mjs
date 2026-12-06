import { allowedEvent, allowedModel } from "./allow.mjs";
import { ALFRED_MODES, BRAIN_MODES, VOICES, knownVoice } from "./catalog.mjs";
import { journalByStation, lastActivityByStation, linkState } from "./presence.mjs";

const ALFRED = new Set(ALFRED_MODES.map((m) => m.id));
const BRAIN = new Set(BRAIN_MODES.map((m) => m.id));

/**
 * Снимок станций для HA. Нет поля — unknown, не догадка.
 * Модель и голос эффективные: станция их не переопределяет, источник — агент.
 * Голос в admin API дерева не подтверждён (его нет в /admin/stations и /config),
 * поэтому без явного voice в строке агента источник unknown.
 */
export function buildSnapshot({ stations, agents, audit, configs, now, volumeSupported = false, speechSupported = false }) {
  const agentById = new Map();
  for (const agent of Array.isArray(agents) ? agents : []) {
    if (agent && typeof agent.id === "number") agentById.set(agent.id, publicAgent(agent));
  }
  const activity = lastActivityByStation(audit);
  const journal = journalByStation(audit);
  const configById = configs instanceof Map ? configs : new Map();
  const out = [];
  for (const row of Array.isArray(stations) ? stations : []) {
    if (!row || typeof row.id !== "number" || typeof row.device !== "string") continue;
    const agent = row.agent_id == null ? null : agentById.get(row.agent_id) ?? null;
    const config = configById.get(row.id) ?? null;
    const link = linkState({ now, activity: activity.get(row.id) });
    out.push(publicStation(row, agent, config, link, { volumeSupported, speechSupported }, journal.get(row.id) ?? []));
  }
  return out.sort((a, b) => a.id - b.id);
}

export function publicStation(row, agent, config, link, caps, journal = []) {
  const model = effectiveModel(agent);
  const voice = effectiveVoice(agent, row);
  return {
    id: row.id,
    device: row.device,
    address: addressOf(row.device),
    name: labelOrNull(row.name),
    room: labelOrNull(row.room),
    agent: agent ? { id: agent.id, slug: agent.slug } : null,
    alfred_mode: ALFRED.has(row.alfred_mode) ? row.alfred_mode : "unknown",
    brain: BRAIN.has(row.brain) ? row.brain : (row.brain == null ? "unknown" : "unknown"),
    model,
    voice,
    link: link.state,
    last_activity: link.at
      ? { at: new Date(link.at).toISOString(), source: link.source, event: allowedEvent(link.event) }
      : null,
    capabilities: {
      volume: Boolean(caps.volumeSupported),
      speech_test: Boolean(caps.speechSupported),
    },
    journal: Array.isArray(journal) ? journal.slice(0, 8) : [],
    config_known: Boolean(config),
  };
}

export function publicAgent(agent) {
  return {
    id: agent.id,
    slug: slugOf(agent.slug),
    model: allowedModel(agent.model),
    voice: knownVoice(agent.voice ?? agent.default_voice ?? null),
  };
}

function slugOf(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,60}$/.test(value) ? value : "unknown";
}

function effectiveModel(agent) {
  if (!agent) return { value: null, source: "unknown" };
  const model = allowedModel(agent.model);
  if (!model) return { value: null, source: "agent", agent_id: agent.id };
  return { value: model, source: "agent", agent_id: agent.id };
}

function effectiveVoice(agent, row) {
  const fromAgent = agent ? knownVoice(agent.voice) : null;
  if (fromAgent) return { value: fromAgent, source: "agent", agent_id: agent.id };
  const fromRow = knownVoice(row.voice);
  if (fromRow) return { value: fromRow, source: "station" };
  return { value: null, source: "unknown" };
}

function addressOf(device) {
  const m = /^(\d+\.\d+\.\d+\.\d+)-5555$/.exec(device);
  return m ? m[1] : null;
}

function labelOrNull(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f]/g, "").trim();
  return text || null;
}

export function catalogFrom(agents) {
  const models = [];
  const seen = new Set();
  for (const agent of Array.isArray(agents) ? agents : []) {
    const model = allowedModel(agent?.model);
    if (!model || seen.has(model)) continue;
    seen.add(model);
    models.push({ id: model, label: model });
  }
  return {
    agents: (Array.isArray(agents) ? agents : [])
      .filter((a) => a && typeof a.id === "number")
      .map((a) => ({ id: a.id, slug: slugOf(a.slug), model: allowedModel(a.model) })),
    alfred_modes: ALFRED_MODES,
    brains: BRAIN_MODES,
    models,
    voices: VOICES.map(({ id, label }) => ({ id, label })),
  };
}
