import { db, VOICE_MIN_S, VOICE_MAX_S } from '../db.js';

export const FINAL_RESERVE_MS = 2800;
export const voiceLimits = { min_s: VOICE_MIN_S, max_s: VOICE_MAX_S, step_s: 1 } as const;
export const validVoiceBudget = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= VOICE_MIN_S && value <= VOICE_MAX_S;

const readSettings = db.prepare('SELECT default_budget_s FROM voice_settings WHERE id = 1');
const readStationBudget = db.prepare(`SELECT s.id AS station_id, v.default_budget_s AS default_s,
  s.voice_budget_s AS override_s, COALESCE(s.voice_budget_s, v.default_budget_s) AS effective_s
  FROM stations s CROSS JOIN voice_settings v WHERE s.id = ? AND v.id = 1`);

export function getVoiceSettings() {
  const row = readSettings.get() as { default_budget_s: number };
  return { ...row, ...voiceLimits };
}

export function getStationVoiceBudget(stationId: number) {
  const row = readStationBudget.get(stationId) as { station_id: number; default_s: number; override_s: number | null; effective_s: number } | undefined;
  return row && { ...row, ...voiceLimits };
}

export interface VoiceWindow {
  readonly startedAt: number;
  readonly effective_s: number;
  readonly deadlineAt: number;
  readonly gatewayDeadlineAt: number;
}

export function resolveVoiceWindow(stationId: number, startedAt: number): VoiceWindow {
  const effective_s = getStationVoiceBudget(stationId)?.effective_s ?? getVoiceSettings().default_budget_s;
  const deadlineAt = startedAt + effective_s * 1000;
  return Object.freeze({ startedAt, effective_s, deadlineAt, gatewayDeadlineAt: deadlineAt - FINAL_RESERVE_MS });
}
