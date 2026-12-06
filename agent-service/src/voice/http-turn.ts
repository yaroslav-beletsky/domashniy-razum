import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { audit } from '../db.js';
import type { VoiceWindow } from './budget.js';
import type { VoiceProbeAttempt } from './probe.js';

const responders = new WeakMap<Response, () => boolean>();
export function canSendVoiceResponse(res: Response): boolean {
  return responders.get(res)?.() ?? (!res.destroyed && !res.writableEnded && !res.headersSent);
}

export function openVoiceResponse(res: Response, stationId: number, agentId: number, window: VoiceWindow, probe?: { attempt: VoiceProbeAttempt; signal: AbortSignal }) {
  const turnId = randomUUID();
  const controller = new AbortController();
  let closedByServer = false;
  const end = probe ? window.startedAt + probe.attempt.delay_s * 1000 + 1000 : window.deadlineAt;
  const deadlinePhases = new Set<string>();
  const record = (event: string, extra?: Record<string, unknown>) => {
    const at = Date.now();
    const meta = { turn_id: turnId, ms: at - window.startedAt, effective_s: window.effective_s, ...extra,
      ...(probe ? { ...probe.attempt, started_at_ms: window.startedAt, at_ms: at,
        ...(event === 'response_sent' ? { response_sent_at_ms: at } : {}),
        ...(event === 'client_closed' ? { client_closed_at_ms: at } : {}) } : {}),
    };
    audit(`voice.${event}`, meta, stationId, agentId);
    if (probe) console.info(JSON.stringify({ event: `voice.${event}`, station_id: stationId, ...meta }));
  };
  const deadline = (phase: 'gateway' | 'turn') => {
    if (deadlinePhases.has(phase)) return;
    deadlinePhases.add(phase);
    record('deadline', { phase });
  };
  const stop = (why: 'deadline' | 'probe_canceled') => {
    if (res.writableEnded || res.destroyed) return;
    if (why === 'deadline') deadline('turn');
    else record(why);
    closedByServer = true;
    controller.abort();
    // Завершаем HTTP без completion: поздний текст не превращаем в TTS.
    if (res.headersSent) res.destroy();
    else res.status(204).end();
  };
  const timer = setTimeout(() => stop('deadline'), Math.max(0, end - Date.now()));
  const onProbeCancel = () => stop('probe_canceled');
  probe?.signal.addEventListener('abort', onProbeCancel, { once: true });
  const cleanup = () => {
    clearTimeout(timer);
    probe?.signal.removeEventListener('abort', onProbeCancel);
  };
  res.once('finish', () => {
    cleanup();
    if (res.statusCode === 200) record('response_sent');
  });
  res.once('close', () => {
    cleanup();
    if (!res.writableFinished && !closedByServer) record('client_closed');
    if (!res.writableFinished) controller.abort();
  });
  const canReply = () => {
    if (res.destroyed || res.writableEnded || res.headersSent || controller.signal.aborted) return false;
    if (Date.now() >= end) { stop('deadline'); return false; }
    return true;
  };
  if (probe) record('probe_started');
  responders.set(res, canReply);
  return { signal: controller.signal, canReply, deadline };
}

export type VoiceResponse = ReturnType<typeof openVoiceResponse>;
