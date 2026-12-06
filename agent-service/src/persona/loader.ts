// Загрузчик персоны из человекочитаемого YAML (persona-station.md §8).
// Источник личности — только этот файл для станций с brain='openclaw'
// (legacy-путь по-прежнему берёт agents.system_prompt; текст персоны в
// конфиг/Workspace OpenClaw не дублируется — он передаётся на каждом turn).
//
// Отсутствующий или битый файл НЕ роняет разговор: brain router честно
// уходит в legacy fallback с audit-событием. Ошибки правки владельцем
// не должны оставлять колонку молчащей.
//
// Кэш по mtime: правка файла применяется со следующего запроса без
// рестарта сервиса. Секреты, device id и коды в файл не класть —
// loader дополнительно отклоняет файл с явными id/токен-паттернами.
import fs from "node:fs";
import { parse as parseYaml } from "yaml";
import { config } from "../config.js";

export interface PersonaPhrases {
  greeting: string;
  waiting: string;
  accepted: string;
  empty_asr: string;
  wrong_name: string;
  error: string;
}

export interface PersonaSpeech {
  confirmMaxChars: number;
  clarifyMaxChars: number;
  normalMaxChars: number;
  detailMaxChars: number;
  hardMaxChars: number;
}

export interface PersonaModeSet {
  weekday: string;
  guest: string;
  quiet: string;
  night: string;
}

export interface Persona {
  name: string;
  ownerForm: "ты" | "вы";
  identity: string;
  style: string;
  boundaries: string;
  home: string;
  roomAliases: Record<string, string>;
  targetAliases: Record<string, string>;
  modes: PersonaModeSet;
  /** Расписания «HH:MM-HH:MM»; пусто — режим не включается автоматически. */
  schedule: { night: string; quiet: string };
  phrases: PersonaPhrases;
  speech: PersonaSpeech;
  alarms: { leakText: string; fireText: string };
}

// Паттерны, которых в редактируемой персоне быть не должно: реальные id,
// токены, entity_id. Домашние человеческие названия — можно.
const FORBIDDEN = [
  /iot_zigbee_[0-9a-f]+/i,
  /entity_id\b/i,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\beyJ[A-Za-z0-9_-]{20,}/, // JWT
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/, // IP-адреса
];

function str(v: unknown, maxLen = 1200): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s.length > maxLen) return null;
  return FORBIDDEN.some((re) => re.test(s)) ? null : s;
}

function num(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : def;
  return Math.min(max, Math.max(min, n));
}

/** «HH:MM-HH:MM» или пусто; иначе null (битая правка). */
function window_(v: unknown): string | null {
  if (v === undefined || v === null || String(v).trim() === "") return "";
  const s = String(v).trim();
  return /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : null;
}

function aliases(v: unknown): Record<string, string> | null {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const key = str(k, 60);
    const target = str(val, 60);
    if (!key || !target) return null;
    out[key] = target;
  }
  return out;
}

function personaFromRaw(raw: unknown): Persona | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const name = str(r.name, 40) ?? "Алиса";
  const ownerForm = r.owner_form === "вы" ? "вы" : "ты";
  const identity = str(r.identity);
  const style = str(r.style);
  const boundaries = str(r.boundaries);
  const home = str(r.home);
  if (!identity || !style || !boundaries || !home) return null;

  const modesRaw = (r.modes ?? {}) as Record<string, unknown>;
  const modes: PersonaModeSet = {
    weekday: str(modesRaw.weekday, 600) ?? "",
    guest: str(modesRaw.guest, 600) ?? "",
    quiet: str(modesRaw.quiet, 600) ?? "",
    night: str(modesRaw.night, 600) ?? "",
  };
  const schedRaw = (modesRaw.schedule ?? {}) as Record<string, unknown>;
  const night = window_(schedRaw.night);
  const quiet = window_(schedRaw.quiet);
  if (night === null || quiet === null) return null;

  const roomAliases = aliases(r.room_aliases);
  const targetAliases = aliases(r.target_aliases);
  if (roomAliases === null || targetAliases === null) return null;

  const ph = (r.phrases ?? {}) as Record<string, unknown>;
  const phrases: PersonaPhrases = {
    greeting: str(ph.greeting, 120) ?? "",
    waiting: str(ph.waiting, 120) ?? "",
    accepted: str(ph.accepted, 120) ?? "",
    empty_asr: str(ph.empty_asr, 120) ?? "",
    wrong_name: str(ph.wrong_name, 120) ?? "",
    error: str(ph.error, 160) ?? "",
  };

  const sp = (r.speech ?? {}) as Record<string, unknown>;
  const speech: PersonaSpeech = {
    confirmMaxChars: num(sp.confirm_max_chars, 60, 20, 150),
    clarifyMaxChars: num(sp.clarify_max_chars, 100, 40, 200),
    normalMaxChars: num(sp.normal_max_chars, 220, 80, 600),
    detailMaxChars: num(sp.detail_max_chars, 450, 200, 950),
    hardMaxChars: num(sp.hard_max_chars, 1024, 200, 1024),
  };

  const al = (r.alarms ?? {}) as Record<string, unknown>;
  const alarms = {
    leakText: str(al.leak_text, 300) ?? "",
    fireText: str(al.fire_text, 300) ?? "",
  };

  return {
    name, ownerForm, identity, style, boundaries, home,
    roomAliases, targetAliases, modes, schedule: { night, quiet },
    phrases, speech, alarms,
  };
}

interface Cache {
  path: string;
  mtimeMs: number;
  persona: Persona | null;
  error?: string;
}
let cache: Cache | null = null;

/** Загрузить персону (с кэшем по mtime). null — файла нет / файл битый. */
export function loadPersona(path: string = config.personaFile): Persona | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(path);
  } catch {
    cache = { path, mtimeMs: -1, persona: null, error: "file missing" };
    return null;
  }
  if (cache && cache.path === path && cache.mtimeMs === st.mtimeMs) return cache.persona;
  let persona: Persona | null = null;
  let error: string | undefined;
  try {
    persona = personaFromRaw(parseYaml(fs.readFileSync(path, "utf8")));
    if (!persona) error = "invalid persona structure";
  } catch (e) {
    persona = null;
    error = String(e).slice(0, 200);
  }
  cache = { path, mtimeMs: st.mtimeMs, persona, error };
  return persona;
}

/** Причина последней неудачной загрузки (для audit/лога; без содержимого). */
export function personaLoadError(): string | undefined {
  return cache?.error;
}
