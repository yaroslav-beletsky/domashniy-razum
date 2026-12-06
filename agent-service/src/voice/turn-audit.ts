// Голосовой аудит хода: что услышали (voice.asr) и что озвучили (voice.final).
// Только текст реплики и финальный ответ — без системного промпта, ключей и
// сырого тела запроса. Пишется на путях, где раньше текста в аудите не было
// (OpenClaw, lanes clarify/yandex). Legacy-раннер пишет agent.final сам.
import { audit, type StationRow } from "../db.js";
import { redactSecrets } from "../notify/max.js";

const ASR_LIMIT = 300;
const ANSWER_LIMIT = 1000;

/** Исходы, которые консоль ходов красит отдельно: ответа по сути нет. */
export const VOICE_OUTCOMES = [
  "executed",
  "no_op",
  "clarify",
  "rejected",
  "unavailable",
  "unconfirmed",
] as const;
export type VoiceOutcome = (typeof VOICE_OUTCOMES)[number];

export function clipVoice(text: unknown, limit: number): string {
  const clean = redactSecrets(String(text ?? "")).replace(/\s+/g, " ").trim();
  return clean.length > limit ? clean.slice(0, limit) : clean;
}

/**
 * Нормализация исхода исполнителя к словарю консоли. Неизвестное
 * (pending, planned, dry_run_blocked, …) не подгоняем под «успех»:
 * это честный no_op — ответа-исполнения не было.
 */
export function normalizeVoiceOutcome(raw: unknown): VoiceOutcome {
  const v = String(raw ?? "");
  return (VOICE_OUTCOMES as readonly string[]).includes(v) ? (v as VoiceOutcome) : "no_op";
}

export interface VoiceTurnAudit {
  station: StationRow;
  agentId?: number | null;
  /** Распознанный текст реплики (ASR). */
  heard: unknown;
  /** Финальный текст, который ушёл в динамик. */
  answer: unknown;
  outcome: unknown;
  /** alfred | lanes | lane yandex | openclaw | legacy_fallback | guard */
  route: string;
  lane?: string;
  /** Имена инструментов хода, если были. */
  tools?: string[];
  model?: string;
  fallback?: boolean;
  /** Длительность распознавания, мс — если источник её отдал. */
  asrMs?: number;
  /** Уверенность ASR 0..1 — если источник её отдал. */
  confidence?: number;
  /** Время хода целиком, мс. */
  ms: number;
}

export function auditVoiceTurn(t: VoiceTurnAudit): void {
  const heard = clipVoice(t.heard, ASR_LIMIT);
  const answer = clipVoice(t.answer, ANSWER_LIMIT);
  const asr: Record<string, unknown> = { text: heard, station: t.station.device };
  if (typeof t.asrMs === "number" && Number.isFinite(t.asrMs)) asr.ms = Math.max(0, Math.round(t.asrMs));
  if (typeof t.confidence === "number" && Number.isFinite(t.confidence)) {
    asr.confidence = Math.round(t.confidence * 1000) / 1000;
  }
  audit("voice.asr", asr, t.station.id, t.agentId ?? null);

  const fin: Record<string, unknown> = {
    text: answer,
    outcome: normalizeVoiceOutcome(t.outcome),
    route: t.route,
    ms: Math.max(0, Math.round(t.ms)),
    station: t.station.device,
  };
  if (t.lane) fin.lane = t.lane;
  if (t.tools?.length) fin.tools = t.tools.slice(0, 12);
  if (t.model) fin.model = t.model;
  if (t.fallback) fin.fallback = true;
  audit("voice.final", fin, t.station.id, t.agentId ?? null);
}
