import { config } from '../config.js';
import { audit, db, type AgentRow, type StationRow } from '../db.js';
import { dispatchHome, homeVoice, matchHomeLabel, parseHomeCommand, parseHomeRead, providerDeps, type HomeChoice, type HomeReadDiagnostic } from '../home/dispatch.js';
import { getHaHomeProvider } from '../home/ha.js';
import { privateHomeQuestion } from '../home/guard.js';
import { haEnabled } from '../home/mapping.js';
import { operationId } from '../home/ops.js';
import { classifyTask } from '../lanes/classifier.js';
import { hasMutationIntent } from '../loop/control.js';
import { executeYandexService } from '../lanes/yandex-service.js';
import { runNativeGeneral } from '../openclaw/native-general.js';
import type { VoiceWindow } from './budget.js';
import { selectedRoute } from './realtime.js';

const pending = new Map<number, { expires: number; text: string; choices: HomeChoice[] }>();
const auditedTurn = db.prepare("SELECT meta FROM audit WHERE station_id=? AND event='dispatch.turn' AND json_valid(meta) AND json_extract(meta, '$.operation_id')=? ORDER BY id DESC LIMIT 1");
const auditedGuard = db.prepare("SELECT 1 FROM audit WHERE station_id=? AND event='guard_decided' AND json_valid(meta) AND json_extract(meta, '$.operation_id')=? LIMIT 1");
const currentMode = db.prepare('SELECT alfred_mode FROM stations WHERE id=?');
const writes = new Set(['turn_on', 'turn_off', 'set_brightness', 'set_color']);
const inFlight = new Map<string, Promise<VoiceResult>>();
type VoiceResult = { text: string; outcome: string; route: string; operation_id: string };

export function dispatchVoice(agent: AgentRow, station: StationRow, text: string, window: VoiceWindow, signal?: AbortSignal, id?: string): Promise<VoiceResult> {
  if (!id) return dispatchVoiceOnce(agent, station, text, window, signal, operationId());
  const key = `${station.id}:${id}`;
  const prior = inFlight.get(key);
  const row = auditedTurn.get(station.id, id) as { meta: string } | undefined;
  const meta = row && JSON.parse(row.meta);
  if (prior || meta?.route === 'fast' && writes.has(meta.requested_action)) {
    // Re-read mode on redelivery; never let a mode change reopen an operation.
    currentMode.get(station.id);
    if (prior) return prior;
    return Promise.resolve({ text: homeVoice(meta.reason_code, meta.outcome, meta.requested_action, meta.requested_value), outcome: meta.outcome, route: 'fast', operation_id: id });
  }
  const task = dispatchVoiceOnce(agent, station, text, window, signal, id).finally(() => inFlight.delete(key));
  inFlight.set(key, task);
  return task;
}

async function dispatchVoiceOnce(agent: AgentRow, station: StationRow, text: string, window: VoiceWindow, signal: AbortSignal | undefined, id: string): Promise<VoiceResult> {
  for (const [stationId, p] of pending) if (p.expires <= Date.now()) pending.delete(stationId);
  const previous = pending.get(station.id);
  pending.delete(station.id);
  const done = (route: 'fast' | 'brain', action: string, outcome: string, reason: string, content: string, extra: {
    service?: string; entity?: string; channel?: string | null; value?: string | number; execution?: string; haRead?: HomeReadDiagnostic[];
  } = {}) => {
    if (auditedTurn.get(station.id, id)) return { text: content, outcome, route, operation_id: id };
    if (route === 'fast' && !auditedGuard.get(station.id, id)) {
      audit('guard_decided', { operation_id: id, reason_code: reason }, station.id, agent.id);
    }
    audit('dispatch.turn', { operation_id: id, occurred_at: new Date().toISOString(), station_id: station.id, route,
      actor: 'station', requested_action: action, service: extra.service ?? null, entity_id: extra.entity ?? null,
      channel: extra.channel ?? null, requested_value: extra.value ?? null, reason_code: reason, execution: extra.execution ?? 'none',
      outcome, latency_ms: Date.now() - window.startedAt, error: null, ...(extra.haRead ? { ha_read: extra.haRead } : {}) }, station.id, agent.id);
    return { text: content, outcome, route, operation_id: id };
  };
  if (privateHomeQuestion(text)) {
    selectedRoute('ha');
    return done('fast', 'read_state', 'denied', 'safety_denied', 'Такого устройства не нашла.');
  }
  const lane = classifyTask(text, { station });
  if (lane.lane === 'yandex_service' && lane.intent) {
    selectedRoute('yandex_service');
    const r = await executeYandexService(station, lane.intent, lane.args);
    audit('dispatch.turn', { operation_id: id, route: 'yandex_service', outcome: r.outcome, intent: r.intent }, station.id, agent.id);
    return { text: r.text, outcome: r.outcome, route: 'yandex_service', operation_id: id };
  }
  const choice = previous && !parseHomeCommand(text) && !parseHomeRead(text) ? matchHomeLabel(previous.choices, text, c => [c.label]) : [];
  const nominalText = choice.length === 1 && previous ? previous.text : text;
  const command = parseHomeCommand(nominalText);
  const read = parseHomeRead(nominalText);
  if (command || read) {
    selectedRoute('ha');
    const action = command?.action ?? (read?.sensor ? 'read_sensor' : 'read_state');
    const step = Math.min(config.homeHaBudgetMs, Math.floor((window.gatewayDeadlineAt - Date.now()) / 2));
    const admission = signal?.aborted ? 'ha_cancelled' : step <= 0 ? 'ha_budget' : !haEnabled() ? 'ha_disabled' : null;
    if (admission) return done('fast', action, command ? 'not_sent' : 'failed', 'ha_unavailable', homeVoice('ha_unavailable', command ? 'not_sent' : 'failed', action), {
      haRead: [{ source: 'admission', code: admission, ms: 0, attempts: 0, failures: [] }],
    });
    const deps = providerDeps(getHaHomeProvider(), station.id, step, signal);
    const call = deps.call;
    deps.call = (...args) => signal?.aborted || Date.now() + step > window.gatewayDeadlineAt
      ? Promise.resolve({ outcome: 'unavailable', reason: 'ha_unavailable', execution: 'none', operation_id: id, ms: 0 }) : call(...args);
    const r = await dispatchHome(nominalText, station.room, deps, id, choice.length === 1 ? choice[0].id : undefined);
    if (r) {
      if (r.choices && !signal?.aborted) pending.set(station.id, { expires: Date.now() + 30_000, text: nominalText, choices: r.choices });
      return done('fast', r.action, r.outcome, r.reason, r.text, r);
    }
  }
  if (hasMutationIntent(text) || lane.lane === 'home' && lane.imperative || lane.lane === 'clarify' && !/^как /i.test(text)) {
    selectedRoute('ha');
    return done('fast', 'unknown', 'clarification', 'ambiguous_target', lane.question ?? 'Уточни одно действие и устройство.');
  }
  selectedRoute(station.brain === 'openclaw' && config.openClawEnabled ? 'openclaw' : 'local');
  const answer = station.brain === 'openclaw'
    ? await runNativeGeneral(station, text, () => window.gatewayDeadlineAt - Date.now(), signal).catch(() => null) : null;
  return done('brain', 'general_question', answer ? 'answered' : 'failed', 'allowed', answer ?? 'Не получилось ответить, повтори, пожалуйста.');
}
