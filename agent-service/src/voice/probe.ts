import { randomUUID } from 'node:crypto';

export const PROBE_MIN_S = 8;
export const PROBE_MAX_S = 30;
export const PROBE_MAX_ATTEMPTS = 40;
const TTL_MS = 30 * 60_000;

export interface VoiceProbeAttempt {
  sequence_id: string;
  attempt_no: number;
  delay_s: number;
  last_attempt: boolean;
}

interface Sequence {
  sequence_id: string;
  station_id: number;
  trigger: string;
  delays_s: number[];
  next: number;
  expires_at: number;
  signal: AbortSignal;
  cancel: () => void;
}

let active: Sequence | undefined;
// By the time the final attempt starts, no further attempt can be assigned;
// retain the cancellation handle so an admin can still cancel in-flight attempts.
let current: Sequence | undefined;

export function normalizeVoiceProbeTrigger(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/ё/gu, 'е')
    .replace(/[\p{P}\s]+/gu, ' ').trim();
}

export function armVoiceProbe(stationId: number, delays: number[], trigger: string) {
  current?.cancel();
  const controller = new AbortController();
  const publicState = { sequence_id: randomUUID(), station_id: stationId, delays_s: [...delays], trigger,
    expires_at: Date.now() + TTL_MS };
  active = current = { ...publicState, trigger: normalizeVoiceProbeTrigger(trigger), next: 0,
    signal: controller.signal, cancel: () => controller.abort() };
  return publicState;
}

export function disarmVoiceProbe(stationId: number): void {
  if (current?.station_id !== stationId) return;
  current.cancel();
  active = current = undefined;
}

export function takeVoiceProbe(stationId: number, text: unknown): { attempt: VoiceProbeAttempt; signal: AbortSignal } | undefined {
  if (active && Date.now() >= active.expires_at) disarmVoiceProbe(active.station_id);
  if (!active || active.station_id !== stationId || typeof text !== 'string' || text.length > 256
    || normalizeVoiceProbeTrigger(text) !== active.trigger) return;
  const sequence = active;
  const delay_s = sequence.delays_s[sequence.next++];
  const last_attempt = sequence.next === sequence.delays_s.length;
  if (last_attempt) active = undefined;
  return { attempt: { sequence_id: sequence.sequence_id, attempt_no: sequence.next, delay_s, last_attempt }, signal: sequence.signal };
}
