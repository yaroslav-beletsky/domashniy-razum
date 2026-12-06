import type { HaArea, HaCatalog } from './ha.js';
import { getHaHomeProvider } from './ha.js';
import type { CatalogLease } from './catalog-sync.js';
import { privateHomeQuestion, safetyDenied, supportsHomePowerDomain, type HomeAction } from './guard.js';
import type { HaEntityState } from './query.js';
import type { HomeResult } from './types.js';
import { operationId } from './ops.js';
import { normText, stripAlice } from '../lanes/classifier.js';

const norm = (value: string) => stripAlice(normText(value));
const inflected = (s: string) => norm(s).split(' ').map(w => w.replace(/^([а-я]{3,}?)(?:ою|ею|ая|ую|ой|яя|юю|ей|ье|ья|а|е|у|ы|и|ю|я)$/u, '$1')).join(' ');
export function matchHomeLabel<T>(values: T[], text: string, labels: (value: T) => string[]): T[] {
  const key = inflected(text);
  return key ? values.filter(v => labels(v).some(l => inflected(l) === key)) : [];
}
export function homeScope(areas: HaArea[], text: string) {
  // An exact catalog name wins over interpreting its suffix as a room (e.g. «Розетка у окна»).
  const place = /(?:^| )(?:в комнате|во|в|на) (.+)$/.exec(text);
  return { subject: place ? text.slice(0, place.index).trim() : text,
    hits: place ? matchHomeLabel(areas, place[1], a => [a.name, a.area_id, ...(a.aliases ?? [])]) : [], explicit: !!place };
}

const ON = /^(включи|включить|зажги|зажечь)$/;
const OFF = /^(выключи|выключить|погаси|погасить)$/;
const COLORS: Record<string, string> = { красный: 'red', зеленый: 'green', синий: 'blue', желтый: 'yellow', белый: 'white', фиолетовый: 'purple', оранжевый: 'orange' };
const NUMBERS: Record<string, number> = Object.fromEntries(['десять','двадцать','тридцать','сорок','пятьдесят','шестьдесят','семьдесят','восемьдесят','девяносто','сто'].map((w, i) => [w, (i + 1) * 10]));
type Command = { action: HomeAction | 'unknown'; rest: string; value?: string | number };
export function parseHomeCommand(text: string): Command | null {
  const s = norm(text);
  const setting = /^(?:поставь|установи|измени|сделай) (яркость|цвет)(?: (.*))?$/.exec(s);
  if (setting) {
    const body = setting[2] ?? '';
    const brightness = setting[1] === 'яркость';
    const p = brightness ? /(?:^| )(?:на )?(\d+|десять|двадцать|тридцать|сорок|пятьдесят|шестьдесят|семьдесят|восемьдесят|девяносто|сто)(?: процент[а-я]*)?$/.exec(body) : /(?:^| )(?:на )?([а-я]+)$/.exec(body);
    const word = p?.[1] ?? '';
    const value = brightness ? (NUMBERS[word] ?? (word ? Number(word) : undefined)) : COLORS[word];
    return { action: brightness ? 'set_brightness' : 'set_color', rest: p && (brightness || value) ? body.slice(0, p.index).trim() : body, value };
  }
  const unsupported = /^(?:открой|закрой|подними|опусти|запусти|перезагрузи|обнови|переключи) (.+)$/.exec(s);
  if (unsupported) return { action: 'unknown', rest: unsupported[1] };
  const words = s.split(' ');
  const actionOf = (w: string) => ON.test(w) ? 'turn_on' : OFF.test(w) ? 'turn_off' : null;
  const head = actionOf(words[0]);
  const action = head ?? actionOf(words.at(-1) ?? '');
  return action ? { action, rest: (head ? words.slice(1) : words.slice(0, -1)).join(' ') } : null;
}

const SENSOR = /(?:^| )(температур[а-я]*|влажност[а-я]*|освещенност[а-я]*|давлени[а-я]*)(?= |$)/;
const SENSOR_CLASS: Record<string, string> = { температур: 'temperature', влажност: 'humidity', освещенност: 'illuminance', давлени: 'pressure' };
const STATE_WORD = /(?:^| )(?:горит|горят|состоян[а-я]*|статус|показани[а-я]*|показывает|включ[её]н[а-я]*|выключ[её]н[а-я]*|открыт[а-я]*|закрыт[а-я]*|работает)(?= |$)/g;
type Read = { rest: string; sensor?: string };
export function parseHomeRead(text: string): Read | null {
  const s = norm(text);
  const sensor = SENSOR.exec(s);
  const question = /\?|(?:^| )ли(?: |$)/.test(text) || /^(?:какая|какое|какой|какие|сколько|что|горит|горят|состояние|статус|показани[а-я]*|включен[а-я]*|выключен[а-я]*|открыт[а-я]*|закрыт[а-я]*|работает)(?: |$)/.test(s);
  if (!question || (!sensor && !s.match(STATE_WORD))) return null;
  const rest = s.replace(/^(?:какая|какое|какой|какие|сколько|что) /, '').replace(STATE_WORD, ' ').replace(/(?:^| )ли(?= |$)/g, ' ').trim().replace(/^у /, '').replace(/\s+/g, ' ');
  return { rest, sensor: sensor ? Object.keys(SENSOR_CLASS).find(k => sensor[1].startsWith(k)) : undefined };
}

const NON_LIGHT = /(?:^| )(?:вент[ие]лятор[а-я]*|вытяж[а-я]*|штор[а-я]*|жалюзи|кондиционер[а-я]*|нагревател[а-я]*|fan|fans|exhaust|blower|curtains?|blinds?|motor)(?= |$)/;
type Target = { id: string; domain: string; name: string; labels: string[]; area: string | null; state?: HaEntityState; hidden: boolean; channel: string | null; lamp: boolean };
export function catalogTargets(catalog: HaCatalog, states: HaEntityState[], access: 'read' | 'write' = 'write'): Target[] {
  const devices = new Map(catalog.devices.map(d => [d.id, d]));
  const byId = new Map(states.map(s => [s.entity_id, s]));
  const counts = new Map<string, number>();
  for (const e of catalog.entities) if (e.device_id && /^(light|switch|fan|cover|climate|lock|siren|valve|humidifier|water_heater|media_player)\./.test(e.entity_id)) counts.set(e.device_id, (counts.get(e.device_id) ?? 0) + 1);
  return catalog.entities.flatMap(e => {
    const device = e.device_id ? devices.get(e.device_id) : undefined;
    if (e.disabled_by || device?.disabled_by) return [];
    const state = byId.get(e.entity_id);
    const [domain, slug] = e.entity_id.split('.');
    const parent = device?.name_by_user || device?.name;
    const multi = !!device && (counts.get(device.id) ?? 0) > 1;
    const own = e.name || e.original_name;
    const friendly = state?.attributes?.friendly_name;
    const labels = [own, ...(e.aliases ?? []), own && parent && `${parent} ${own}`,
      !multi && parent, typeof friendly === 'string' && (!multi || !parent || norm(friendly) !== norm(parent)) && friendly, slug];
    const names = [...new Set(labels.filter((v): v is string => typeof v === 'string' && !!norm(v) && (!multi || !parent || norm(v) !== norm(parent))))];
    return [{ id: e.entity_id, domain, name: names[0] ?? slug, labels: names, area: e.area_id || device?.area_id || null, state,
      hidden: !!(e.device_id && !device) || safetyDenied(e.entity_id, e, device, state, access), channel: multi ? own || slug : null,
      lamp: domain === 'light' && ![...names, parent ?? ''].some(name => NON_LIGHT.test(norm(name))) && state?.attributes?.entity_id === undefined }];
  });
}

export type HomeChoice = { id: string; label: string };
const HA_READ_FAILURES = ['ha_connect_failed', 'ha_disconnected', 'ha_timeout', 'ha_unauthorized', 'ha_request_failed', 'ha_token_missing', 'ha_invalid_response', 'ha_cancelled', 'ha_read_failed', 'ha_catalog_syncing', 'ha_catalog_changed', 'ha_catalog_expired'] as const;
type HomeReadCode = typeof HA_READ_FAILURES[number] | 'ok' | 'ha_disabled' | 'ha_budget';
export type HomeReadDiagnostic = { source: 'catalog_ws' | 'states_rest' | 'admission'; code: HomeReadCode; ms: number; attempts: number; failures: HomeReadCode[] };
export type HomeTurnResult = { outcome: string; reason: string; text: string; operation_id: string; action: string; entity?: string; channel?: string | null; value?: string | number; execution: 'none' | 'read' | 'write' | 'dry_run'; service?: string; ms: number; choices?: HomeChoice[]; haRead?: HomeReadDiagnostic[] };
export interface HomeDispatchDeps {
  catalog: (budgetMs: number, signal?: AbortSignal) => Promise<CatalogLease>;
  states: (budgetMs: number, signal?: AbortSignal) => Promise<HaEntityState[]>;
  call: (entityId: string, action: Command['action'], opId: string, value?: string | number, targetCurrent?: () => boolean) => Promise<HomeResult>;
  now?: () => number;
  readBudgetMs?: number;
  signal?: AbortSignal;
}

async function readHa<T>(source: 'catalog_ws' | 'states_rest', read: (budgetMs: number, signal?: AbortSignal) => Promise<T>, deadline: number, now: () => number, signal?: AbortSignal): Promise<{ value?: T; diagnostic: HomeReadDiagnostic }> {
  const started = now();
  const failures: HomeReadCode[] = [];
  let attempts = 0;
  const finish = (code: HomeReadCode, value?: T) => ({ value, diagnostic: { source, code, ms: now() - started, attempts, failures } });
  const maxAttempts = source === 'catalog_ws' ? 1 : 2;
  while (attempts < maxAttempts) {
    if (signal?.aborted) return finish('ha_cancelled');
    const remaining = deadline - now();
    if (remaining <= 0) return finish('ha_budget');
    // Reserve room for one more request even when the first one times out.
    const budget = attempts++ === 0 && maxAttempts > 1 ? Math.max(1, Math.floor(remaining / 2)) : remaining;
    const timeout = AbortSignal.timeout(budget);
    const attemptSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const value = await read(budget, attemptSignal);
      if (signal?.aborted) return finish('ha_cancelled');
      if (now() >= deadline) return finish('ha_budget');
      if (!timeout.aborted) return finish('ok', value);
      failures.push('ha_timeout');
    } catch (error) {
      if (signal?.aborted) return finish('ha_cancelled');
      const message = error instanceof Error ? error.message : '';
      failures.push(timeout.aborted || error instanceof Error && error.name === 'TimeoutError' ? 'ha_timeout'
        : HA_READ_FAILURES.find(code => code === message) ?? 'ha_read_failed');
    }
    const last = failures[failures.length - 1];
    if (last === 'ha_unauthorized' || last === 'ha_token_missing' || last === 'ha_cancelled' || last === 'ha_catalog_changed') return finish(last);
  }
  return finish(failures[failures.length - 1]);
}

export function homeVoice(reason: string, outcome: string, action: string, value?: string | number): string {
  if (reason === 'safety_denied' || reason === 'not_found') return 'Такого устройства не нашла.';
  if (reason === 'ambiguous_target') return 'Какую именно цель выбрать?';
  if (reason === 'target_type_mismatch') return 'Назови конкретную лампу.';
  if (reason === 'unsupported_action') return 'Это действие пока не поддерживается.';
  if (reason === 'invalid_action_data') return action === 'set_color' ? 'Какой цвет выбрать?' : action === 'set_brightness' ? 'Какую яркость поставить?' : 'Уточни команду.';
  if (reason === 'station_dry_run') return 'Команду приняла. Это проба, ничего не меняла.';
  if (reason === 'station_mode_unknown') return 'Не определила режим станции. Команду не отправляла.';
  if (outcome === 'unconfirmed') return 'Команду отправила, но результат не подтверждён.';
  if (outcome === 'entity_unavailable') return 'Устройство не отвечает.';
  if (outcome === 'not_sent' || reason === 'ha_unavailable') return action.startsWith('read_') ? 'Дом сейчас недоступен.' : 'Дом сейчас недоступен. Команду не отправляла.';
  if (outcome === 'no_change') return action === 'turn_on' ? 'Уже включено.' : action === 'turn_off' ? 'Уже выключено.' : 'Уже установлено.';
  if (outcome === 'confirmed') {
    if (action === 'turn_on') return 'Включила.';
    if (action === 'turn_off') return 'Выключила.';
    if (action === 'set_brightness') return `Поставила яркость: ${value} процентов.`;
    return `Поставила ${Object.keys(COLORS).find(k => COLORS[k] === value) ?? ''} цвет.`;
  }
  return 'Не получилось выполнить команду.';
}

const LIGHT = /^(?:свет|ламп[аеуы]|освещение)(?: |$)/;
const GENERIC_LIGHT = /^(?:свет|ламп[аеуы]|освещение)$/;
const STATE_VOICE: Record<string, string> = { on: 'включено', off: 'выключено', open: 'открыто', closed: 'закрыто', opening: 'открывается', closing: 'закрывается', playing: 'воспроизводится', paused: 'на паузе' };
function readVoice(t: Target): { outcome: string; text: string } {
  const read = t.state;
  const sensor = t.domain === 'sensor' || t.domain === 'binary_sensor';
  if (!read || read.state === 'unavailable') return { outcome: 'entity_unavailable', text: sensor ? 'Датчик не отвечает.' : 'Устройство не отвечает.' };
  if (!read.state.trim() || read.state === 'unknown' || read.state === 'none') return { outcome: 'no_data', text: 'Пока нет данных.' };
  const unit = read.attributes?.unit_of_measurement;
  const spoken = t.domain === 'light' && ['on', 'off'].includes(read.state) ? (read.state === 'on' ? 'Свет горит' : 'Свет не горит') : STATE_VOICE[read.state] ?? read.state;
  const n = Math.abs(Number(read.state));
  const degrees = !Number.isInteger(n) || (n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14)) ? 'градуса' : n % 10 === 1 && n % 100 !== 11 ? 'градус' : 'градусов';
  return { outcome: 'answered', text: `${spoken}${unit === '°C' || unit === '℃' ? ` ${degrees} по Цельсию` : unit === '°F' ? ` ${degrees} по Фаренгейту` : typeof unit === 'string' ? ` ${unit}` : ''}.` };
}

export async function dispatchHome(text: string, stationRoom: string | null, deps: HomeDispatchDeps, id = operationId(), chosenId?: string): Promise<HomeTurnResult | null> {
  const now = deps.now ?? Date.now;
  const started = now();
  const command = parseHomeCommand(text);
  const privateQuery = privateHomeQuestion(text);
  const read = command ? null : privateQuery ? { rest: '' } as Read : parseHomeRead(text);
  if (!command && !read) return null;
  const action = command?.action ?? (read?.sensor ? 'read_sensor' : 'read_state');
  let haRead: HomeReadDiagnostic[] | undefined;
  const done = (reason: string, outcome: string, extra: Partial<HomeTurnResult> = {}): HomeTurnResult => ({
    action, value: command?.value, execution: 'none', reason, outcome, text: homeVoice(reason, outcome, action, command?.value),
    operation_id: id, ms: now() - started, ...(haRead ? { haRead } : {}), ...extra,
  });
  if (privateQuery) return done('safety_denied', 'denied');
  const raw = command?.rest ?? read!.rest;
  if (command && (/[＊*]|\b[a-z_]+\.[a-z0-9_]+\b/i.test(text) || /(?:^| )(?:и|или|либо|затем|потом|если|когда|не|все|оба)(?: |$)/.test(raw))) return done('ambiguous_target', 'clarification');
  const deadline = started + (deps.readBudgetMs ?? 4000);
  const registry = await readHa('catalog_ws', deps.catalog, deadline, now, deps.signal);
  haRead = [registry.diagnostic];
  const stale = () => {
    registry.diagnostic.code = deps.signal?.aborted ? 'ha_cancelled' : now() >= deadline ? 'ha_budget' : 'ha_catalog_changed';
    return done('ha_unavailable', command ? 'not_sent' : 'failed');
  };
  const lease = registry.value;
  if (!lease) return done('ha_unavailable', command ? 'not_sent' : 'failed');
  if (!lease.current()) return stale();
  const live = await readHa('states_rest', async (budget, signal) => {
    if (!lease.current()) throw new Error('ha_catalog_changed');
    const states = await deps.states(budget, signal);
    if (!Array.isArray(states)) throw new Error('ha_invalid_response');
    return states;
  }, deadline, now, deps.signal);
  haRead.push(live.diagnostic);
  const states = live.value;
  if (!lease.current() || deps.signal?.aborted || now() >= deadline) return stale();
  if (!states) return done('ha_unavailable', command ? 'not_sent' : 'failed');
  const catalog = lease.catalog;
  const allTargets = catalogTargets(catalog, states, command ? 'write' : 'read');
  const fullName = matchHomeLabel(allTargets, raw, t => t.labels);
  const scope = fullName.length ? { subject: raw, hits: [], explicit: false } : homeScope(catalog.areas, raw);
  if (scope.explicit && scope.hits.length !== 1) return done(scope.hits.length ? 'ambiguous_target' : 'not_found', scope.hits.length ? 'clarification' : 'denied');
  const subject = scope.subject || (command && ['set_brightness', 'set_color'].includes(action) ? 'свет' : '');
  const generic = GENERIC_LIGHT.test(subject);
  const stationAreas = matchHomeLabel(catalog.areas, stationRoom ?? '', a => [a.name, a.area_id, ...(a.aliases ?? [])]);
  const room = scope.hits[0] ?? ((generic || read?.sensor) && stationAreas.length === 1 ? stationAreas[0] : undefined);
  const targets = allTargets.filter(t => !room || t.area === room.area_id);
  const sensorClass = read?.sensor ? SENSOR_CLASS[read.sensor] : undefined;
  const exact = matchHomeLabel(targets, subject, t => t.labels);
  const tail = subject.replace(LIGHT, '').trim();
  const hits = exact.length ? exact : generic ? targets.filter(t => t.lamp) : sensorClass
    ? targets.filter(t => t.domain === 'sensor' && t.state?.attributes?.device_class === sensorClass)
    : tail !== subject ? matchHomeLabel(targets, tail, t => t.labels) : [];
  if (!lease.current() || deps.signal?.aborted || now() >= deadline) return stale();
  const selected = chosenId ? hits.filter(t => t.id === chosenId) : hits;
  const visible = selected.filter(t => !t.hidden);
  if (!visible.length) return done(selected.length ? 'safety_denied' : 'not_found', 'denied');
  const typed = visible.filter(t => !(LIGHT.test(subject) || action === 'set_brightness' || action === 'set_color') || t.lamp);
  if (!typed.length) return done('target_type_mismatch', 'denied');
  // Only domains that implement the requested power action can compete for it.
  // Keep the live checks (including state and per-device capabilities) in the provider.
  const eligible = action === 'turn_on' || action === 'turn_off' ? typed.filter(t => supportsHomePowerDomain(t.domain)) : typed;
  if (!eligible.length) return done('unsupported_action', 'denied');
  if (eligible.length > 1) {
    const choices = eligible.filter(t => matchHomeLabel(eligible, t.name, v => [v.name]).length === 1).slice(0, 3).map(t => ({ id: t.id, label: t.name }));
    return done('ambiguous_target', 'clarification', choices.length > 1 ? { text: `Какую именно: ${choices.map(c => c.label).join(', ')}?`, choices } : {});
  }
  const t = eligible[0];
  const target = { entity: t.id, channel: t.channel };
  if (!command) return done('allowed', 'answered', { ...target, ...readVoice(t), execution: 'read' });
  if (action === 'unknown' || t.domain === 'cover') return done('unsupported_action', 'denied', target);
  let r: HomeResult;
  try { r = await deps.call(t.id, command.action, id, command.value, lease.current); }
  catch { return done('ha_unavailable', 'failed', { ...(lease.current() ? target : {}), text: 'Не смогла подтвердить результат.' }); }
  const reason = r.outcome === 'executed' || r.outcome === 'no_change' || r.reason === 'entity_unavailable' || (r.outcome === 'unconfirmed' && r.reason === 'confirmation_timeout') ? 'allowed'
    : ['safety_denied', 'not_found', 'unsupported_action', 'invalid_action_data', 'station_dry_run', 'station_mode_unknown'].includes(r.reason) ? r.reason : 'ha_unavailable';
  const outcome = r.outcome === 'executed' ? 'confirmed' : r.execution === 'dry_run' ? 'simulated' : r.reason === 'entity_unavailable' ? 'entity_unavailable' : r.outcome === 'unavailable' ? 'not_sent' : r.outcome === 'rejected' ? 'denied' : r.outcome;
  return done(reason, outcome, { ...(!lease.current() || r.reason === 'catalog_changed' || reason === 'safety_denied' || reason === 'not_found' ? {} : target), execution: r.outcome === 'executed' ? 'write' : r.execution ?? 'none',
    service: r.outcome === 'executed' || r.outcome === 'unconfirmed' ? (action === 'turn_off' ? 'turn_off' : 'turn_on') : undefined });
}

export function providerDeps(home: ReturnType<typeof getHaHomeProvider>, stationId: number, budget?: number, signal?: AbortSignal): HomeDispatchDeps {
  return { readBudgetMs: budget, signal, catalog: (ms, readSignal) => home.catalogLease(ms, readSignal),
    states: (ms, readSignal) => home.readVoiceStates(ms, readSignal),
    call: (entity, action, id, value, targetCurrent) => home.call(entity, action, value, id, stationId, budget, signal, targetCurrent) };
}
