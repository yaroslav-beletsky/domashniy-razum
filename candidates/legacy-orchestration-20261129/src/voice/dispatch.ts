import { alfredDispatchHa } from '../alfred/service.js';
import { config } from '../config.js';
import { audit, type AgentRow, type StationRow } from '../db.js';
import { homeScope, matchHomeLabel, parseHomeCommand, providerDeps, type HomeChoice } from '../home/dispatch.js';
import { getHaHomeProvider } from '../home/ha.js';
import { haEnabled } from '../home/mapping.js';
import { HomeQuery, type HaEntityState } from '../home/query.js';
import { classifyTask, normText, stripAlice } from '../lanes/classifier.js';
import { executeYandexService } from '../lanes/yandex-service.js';
import type { ChatMessage } from '../llm/litellm.js';
import { runNativeGeneral } from '../openclaw/native-general.js';
import { hasMutationIntent } from '../loop/control.js';
import { FINAL_RESERVE_MS, HARD_VOICE_DEADLINE_MS } from '../loop/runner.js';

export const CLARIFY_TTL_MS = 20_000;
type ReadChoice = { label: string; readArea: string; name?: string; domain?: 'light' };
type Choice = HomeChoice | ReadChoice | { label: string; restored: string };
const pending = new Map<number, { expires: number; choices: Choice[] }>();

function remember(station: StationRow, choices: Choice[], now: number) {
  if (choices.length) pending.set(station.id, { expires: now + CLARIFY_TTL_MS, choices });
}

const LIGHT = /(?:^| )(свет[а-я]*|ламп[а-я]*|торшер[а-я]*|освещени[а-я]*|люстр[а-я]*|ночник[а-я]*)(?= |$)/;
const SENSOR = /(?:^| )(температур[а-я]*|влажност[а-я]*|освещенност[а-я]*|давлени[а-я]*)(?= |$)/;
const SENSOR_NAMES = [['температур', 'температура'], ['влажност', 'влажность'], ['освещенност', 'освещенность'], ['давлени', 'давление']];
const STATE = /(?:^| )(?:включ[её]н[а-я]*|выключ[её]н[а-я]*|горит|горят|состоян[а-я]*)(?= |$)/;
const QUESTION = /^(?:какая|какое|какие|какой|сколько|что|горит|горят|включен|выключен)(?: |$)/;

async function queryState(text: string, station: StationRow, name: string | undefined, domain: 'light' | undefined, budget: number, now: () => number, choice?: ReadChoice) {
  const ha = getHaHomeProvider();
  // One fresh catalog for strict room resolution and the existing read-only formatter.
  const catalog = await ha.readCatalog(budget).catch(() => null);
  if (!catalog) return answer('home', 'unavailable', 'Дом сейчас недоступен.');
  const scope = homeScope(catalog.areas, text.replace(/ (?:включен[а-я]*|выключен[а-я]*|горит|горят)(?: ли)?$/, ''), station.room);
  const room = choice ? catalog.areas.find(a => a.area_id === choice.readArea && matchHomeLabel([a], choice.label, x => [x.name]).length === 1) :
    scope.hits.length === 1 ? scope.hits[0] : undefined;
  if (!room) {
    const candidates = scope.hits.length ? scope.hits : catalog.areas;
    const choices = candidates.slice(0, 3).filter(a => matchHomeLabel(candidates, a.name, x => [x.name]).length === 1)
      .map(a => ({ label: a.name, readArea: a.area_id, name, domain }));
    remember(station, choices, now());
    return answer('home', 'clarify', `В какой комнате проверить${choices.length ? ': ' + choices.map(c => c.label.slice(0, 30)).join(', ') : ''}?`);
  }
  const roomByDevice = new Map(catalog.devices.filter(d => !d.disabled_by).map(d => [d.id, d.area_id]));
  const inRoom = new Set(catalog.entities.filter(e => !e.disabled_by &&
    (!e.device_id || roomByDevice.has(e.device_id)) &&
    (e.area_id || (e.device_id && roomByDevice.get(e.device_id))) === room.area_id).map(e => e.entity_id));
  const q = new HomeQuery({ catalog: async () => catalog, states: async (ms: number) =>
    (await ha.restGet<HaEntityState[]>('/api/states', ms)).filter(s => inRoom.has(s.entity_id)) });
  const hit = await q.run({ what: 'state', area: room.area_id, name, domain }, budget);
  return answer('home', hit.outcome === 'ambiguous' ? 'clarify' : hit.ok ? 'no_op' : hit.outcome, hit.voice ?? 'В этой комнате таких данных не нашла.');
}

function answer(route: string, outcome: string, text: string, extra?: Record<string, unknown>) {
  return { route, outcome, text, extra };
}

/** One policy for authenticated agent turns; doesn't consult stopped station-config. */
export async function dispatchVoice(agent: AgentRow, station: StationRow, messages: ChatMessage[], startedAt: number, now = Date.now) {
  const original = String(messages.filter(m => m.role === 'user').at(-1)?.content ?? '');
  const time = now();
  for (const [key, item] of pending) if (item.expires <= time) pending.delete(key);
  const item = pending.get(station.id);
  pending.delete(station.id); // consume once, before any await; never retry a selection
  if ((item || parseHomeCommand(original)) && /[＊*]|\b(?:light|switch)\.[a-z0-9_]+\b/i.test(original)) {
    return answer('clarify', 'rejected', 'Назови одну лампу обычным именем. Команду не отправляла.');
  }
  let text = stripAlice(normText(original));
  const matches = item && text.length <= 80 && text.split(' ').length <= 4 ? matchHomeLabel(item.choices, text, x => [x.label]) : [];
  const choice = matches.length === 1 ? matches[0] : undefined;
  if (choice && 'restored' in choice) text = choice.restored;
  // A short unmatched reply to a lamp selection is not a new general turn.
  if (item?.choices.some(c => 'areaId' in c && c.entity) && !choice &&
    !parseHomeCommand(text) && text.length <= 80 && text.split(' ').length <= 4) {
    return answer('home', 'rejected', 'Не выбрала лампу. Повтори команду с её именем.');
  }
  const homeChoice = choice && 'areaId' in choice ? choice : undefined;
  const readChoice = choice && 'readArea' in choice ? choice : undefined;
  const lane = classifyTask(text, { station });
  if (!homeChoice && !readChoice && lane.lane === 'clarify' && (lane.rule_ids.includes('guard.bare_verb') || lane.rule_ids.includes('guard.multi_action'))) {
    remember(station, lane.pending ?? [], now());
    return answer('clarify', 'clarify', lane.question ?? 'Уточни, пожалуйста.');
  }
  if (!homeChoice && !readChoice && lane.lane === 'yandex_service' && lane.intent && !/(?:^| )(?:не|или|если|когда)(?= |$)/.test(text)) {
    const media = await executeYandexService(station, lane.intent, lane.args);
    return answer('yandex_service', media.outcome, media.text, { intent: media.intent });
  }

  const budget = Math.min(agent.budget_ms, HARD_VOICE_DEADLINE_MS) - (Date.now() - startedAt) - FINAL_RESERVE_MS;
  const sensor = SENSOR.exec(text)?.[1];
  const light = LIGHT.exec(text)?.[1];
  const stateQuestion = (!hasMutationIntent(original) || (!parseHomeCommand(text) && !!light && STATE.test(text))) &&
    (QUESTION.test(text) || /\?|(?:^| )ли(?= |$)/.test(original) || (light && STATE.test(text))) &&
    (sensor || (light && STATE.test(text)));
  const command = homeChoice || parseHomeCommand(text);
  if (readChoice || command || stateQuestion || hasMutationIntent(original) || (lane.lane === 'home' && lane.imperative && !/^как /.test(text))) {
    if (!readChoice && !command && !stateQuestion) return answer('clarify', 'clarify', 'Уточни одно действие и лампу. Команду не отправляла.');
    if (!haEnabled() || budget < 2) return answer('home', 'unavailable', 'Дом сейчас недоступен. Команду не отправляла.');
    // Fresh read and write/readback each receive at most half the available window.
    const step = Math.max(1, Math.min(config.homeHaBudgetMs, Math.floor(budget / 2)));
    if (readChoice) return queryState(text, station, readChoice.name, readChoice.domain, step, now, readChoice);
    if (stateQuestion && !homeChoice) return queryState(text, station, SENSOR_NAMES.find(([stem]) => sensor?.startsWith(stem))?.[1] ??
      (light && /^(?:торшер|ночник|люстр)/.test(light) ? light.replace(/(?:а|у|ы|е)$/, '') : undefined), sensor ? undefined : 'light', step, now);
    const r = await alfredDispatchHa(text, station.room, providerDeps(getHaHomeProvider(), step), {
      choice: homeChoice, readOnly: station.alfred_mode === 'dry_run' || station.alfred_mode === 'shadow',
    });
    if (!r) return answer('home', 'rejected', 'Команду не отправляла.');
    if (r.outcome === 'clarify') remember(station, r.choices ?? [], now());
    return answer('home', r.outcome, r.text, { entity: r.entity, operation_id: r.operation_id });
  }
  if (lane.lane === 'clarify' && !/^как /.test(text)) return answer('clarify', 'clarify', lane.question ?? 'Уточни, пожалуйста.');

  if (!config.openClawEnabled) return answer('refused', 'unavailable', 'Сейчас не могу ответить: голосовой мозг выключен.');
  const oc = await runNativeGeneral({ agent, station, messages, turnStartedAt: startedAt });
  if (oc.ok && oc.content) return answer('openclaw', 'executed', oc.content, { tools: oc.tools?.map(t => t.name) });
  audit('brain.refused', { reason: oc.reason?.slice(0, 300) }, station.id, agent.id);
  return answer('refused', 'unavailable', 'Не получилось ответить, повтори, пожалуйста.');
}
// СВЕРКА 06.12.2026: сверен полностью — только типы; readOnly из alfred_mode dry_run/shadow (строка 106) и вызов runNativeGeneral совпадают с dist.
