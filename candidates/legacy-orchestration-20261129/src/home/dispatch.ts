// Единый домашний разбор для всех колонок: динамический каталог HA
// (комнаты, устройства, сущности), свежее состояние и ровно один exact
// light on/off. Ручного списка целей в маршрутизации нет. Опасные нагрузки,
// замки, тревога и вода сюда не попадают — отказ до вызова.
import type { HaArea, HaCatalog, HaEntity } from './ha.js';
import type { HaEntityState } from './query.js';
import { operationId } from './ops.js';
import type { HomeProvider, HomeResult, HomeState } from './types.js';
import { normText, stripAlice } from '../lanes/classifier.js';

/** Домены, которыми диспетчер вообще управляет. Всё остальное — отказ. */
export const CONTROLLABLE_DOMAINS = ['light'] as const;

/**
 * Имя или сущность, которые нельзя включить голосом даже внутри switch/light:
 * замки, тревога, вода, сирены, розетки и прочие опасные нагрузки.
 */
const DANGER = /(lock|alarm|siren|water|valve|leak|flood|gas|boiler|heater|pump|socket|outlet|plug|замок|тревог|сирен|вод|клапан|протеч|потоп|газ|кот[её]л|насос|обогрев|розетк|вилк)/i;
const NON_LIGHT = /(?:^| )(?:вент[ие]лятор[а-я]*|вытяж[а-я]*|штор[а-я]*|жалюзи|кондиционер[а-я]*|нагревател[а-я]*|fan|fans|exhaust|blower|curtains?|blinds?|motor)(?= |$)/;
const GENERIC_NAME = /^(?:свет|лампа|освещение|light|lighting|lamp|канал|channel|реле|relay|переключатель|выключатель|switch|группа|group|устройство|device|нагрузка|load|неизвестно|unknown)(?: [0-9]+)?$/;
const LIGHT_CLASS = new Set(['light', 'lighting']);
const LIGHT_LABEL = 'voice_light'; // optional HA entity label ID; never inherited from device/area

export type HomeTurnOutcome = 'executed' | 'no_op' | 'unconfirmed' | 'unavailable' | 'rejected' | 'clarify';

export interface HomeTurnResult {
  outcome: HomeTurnOutcome;
  /** Короткий текст для озвучки, без markdown. */
  text: string;
  /** entity_id, если цель выбрана однозначно. */
  entity?: string;
  operation_id?: string;
  ms: number;
  choices?: HomeChoice[];
}

export interface HomeChoice { label: string; entity?: string; subject?: string; areaId: string | null; acrossAreas?: boolean; action: 'turn_on' | 'turn_off' }
export interface HomeTurnOptions { choice?: HomeChoice; readOnly?: boolean }

export interface HomeDispatchDeps {
  catalog: () => Promise<HaCatalog>;
  states: () => Promise<HaEntityState[]>;
  call: (entityId: string, service: 'turn_on' | 'turn_off', opId: string, grant: CatalogLightGrant) => Promise<HomeResult>;
  now?: () => number;
}

// A one-shot capability for an exact target and action, minted only after
// this turn's resolver/read-only checks. Not constructible from JSON/entity ID.
declare const catalogLightGrant: unique symbol;
export type CatalogLightGrant = { readonly [catalogLightGrant]: true };
const grants = new WeakMap<CatalogLightGrant, { entity: string; service: string; opId: string }>();
export function consumeCatalogLightGrant(grant: CatalogLightGrant | undefined, entity: string, service: string, opId: string): boolean {
  if (!grant) return false;
  const binding = grants.get(grant);
  grants.delete(grant);
  return binding?.entity === entity && binding.service === service && binding.opId === opId;
}

interface Target {
  entity_id: string;
  name: string;
  areaId: string | null;
  labels: string[];
}

const norm = (s: unknown): string => normText(String(s ?? ''));
const stem = (s: string): string => s.replace(/^([а-я]{3,}?)(?:ою|ею|ая|ую|ой|яя|юю|ей|ье|ья|а|е|у|ы|и|ю|я)$/u, '$1');
const inflected = (s: string): string => norm(s).split(' ').map(stem).join(' ');

/** Целый label (не substring/префикс имени вроде «бра» в «брат»). */
export function matchHomeLabel<T>(values: T[], text: string, labels: (value: T) => string[]): T[] {
  const key = norm(text);
  if (!key) return [];
  // Не отдаём приоритет точному варианту: он может совпадать с падежом
  // другого устройства. Такая коллизия тоже требует уточнения.
  return values.filter(v => labels(v).some(l => inflected(l) === inflected(key)));
}

const ON = /^(включи|включить|зажги|зажечь)$/;
const OFF = /^(выключи|выключить|погаси|погасить)$/;

/** «включи свет» / «выключи торшер в кабинете» → действие и остаток. null — не команда света. */
export function parseHomeCommand(text: string): { action: 'turn_on' | 'turn_off'; rest: string } | null {
  const words = stripAlice(norm(text)).split(' ').filter(Boolean);
  if (!words.length) return null;
  const head = ON.test(words[0]) ? 'turn_on' : OFF.test(words[0]) ? 'turn_off' : null;
  const tail = ON.test(words.at(-1) ?? '') ? 'turn_on' : OFF.test(words.at(-1) ?? '') ? 'turn_off' : null;
  const action = head ?? tail;
  if (!action) return null;
  const rest = (head ? words.slice(1) : words.slice(0, -1)).join(' ').trim();
  return { action, rest };
}

export function unsafeLightState(attributes: Record<string, unknown> | undefined): boolean {
  // friendly_name may be composed with the shared device name by HA.
  return attributes?.entity_id !== undefined || vetoClass(attributes?.device_class);
}

function vetoClass(value: unknown): boolean {
  const cls = norm(value);
  return !!cls && !LIGHT_CLASS.has(cls);
}

function lightNames(entity: HaEntity, computedName?: string, attributes?: Record<string, unknown>): string[] | null {
  const ownNames = [entity.name, entity.original_name, ...(entity.aliases ?? [])]
    .filter((value): value is string => typeof value === 'string' && !!norm(value));
  const id = entity.entity_id.slice('light.'.length);
  const classes = [entity.device_class, entity.original_device_class, attributes?.device_class];
  if (unsafeLightState(attributes) || classes.some(vetoClass) ||
    [id, ...ownNames].map(norm).some(name => NON_LIGHT.test(name) || DANGER.test(name))) return null;

  const aliases = (entity.aliases ?? []).filter((value): value is string => typeof value === 'string' && !!norm(value));
  const primary = entity.name?.trim() || entity.original_name?.trim() || computedName;
  const modes = attributes?.supported_color_modes;
  const hasLightMode = Array.isArray(modes) && modes.some(mode =>
    ['brightness', 'color_temp', 'hs', 'xy', 'rgb', 'rgbw', 'rgbww', 'white'].includes(mode));
  const labels = [...new Set([primary, ...aliases].filter((name): name is string =>
    typeof name === 'string' && /\p{L}/u.test(name) && !GENERIC_NAME.test(norm(name))))];
  if (!labels.length && !hasLightMode && !classes.some(cls => LIGHT_CLASS.has(norm(cls))) && !entity.labels?.includes(LIGHT_LABEL)) return null;
  // Do not revive the integration's old name after an HA user rename.
  return labels;
}

/** Управляемые цели каталога: только light без опасных имён, в известной зоне. */
export function controllableTargets(catalog: HaCatalog, states: HaEntityState[] = []): Target[] {
  const areas = new Map(catalog.areas.map(a => [a.area_id, a]));
  const devices = new Map(catalog.devices.map((d) => [d.id, d]));
  const actuatorCounts = new Map<string, number>();
  for (const e of catalog.entities) {
    if (e.device_id && /^(?:light|switch|fan|cover|climate|lock|siren|valve|humidifier|water_heater)\./.test(e.entity_id)) {
      actuatorCounts.set(e.device_id, (actuatorCounts.get(e.device_id) ?? 0) + 1);
    }
  }
  const attributes = new Map(states.map(s => [s.entity_id, s.attributes]));
  const out: Target[] = [];
  for (const e of catalog.entities) {
    if (e.disabled_by || e.entity_category || !/^light\.[a-z0-9_]+$/.test(e.entity_id)) continue;
    const device = e.device_id ? devices.get(e.device_id) : undefined;
    if ((e.device_id && !device) || device?.disabled_by) continue;
    const areaId = e.area_id || device?.area_id;
    const room = areaId ? areas.get(areaId) : undefined;

    // HA can omit aliases entirely. Only non-empty string aliases are names;
    // null (computed-name sentinel), [] and omission don't supply a name.
    // Never inherit a composite name from a relay with multiple channels.
    const computedName = device && (!e.area_id || e.area_id === device.area_id) &&
      actuatorCounts.get(device.id) === 1 && !e.aliases?.some(alias => typeof alias === 'string' && !!norm(alias)) &&
      !e.name?.trim() && !e.original_name?.trim() && !/[+/&]/.test(device.name_by_user ?? '') &&
      ![NON_LIGHT, DANGER].some(pattern => pattern.test(norm(device.name_by_user)))
      ? device.name_by_user?.trim() : undefined;
    const labels = lightNames(e, computedName, attributes.get(e.entity_id));
    if (!labels) continue;
    out.push({
      entity_id: e.entity_id,
      name: labels[0] ?? 'свет', areaId: room?.area_id ?? null, labels,
    });
  }
  return out;
}

/** Явно сказанная, но неизвестная/неоднозначная комната не заменяется своей. */
export function homeScope(areas: HaArea[], text: string, stationRoom: string | null) {
  const place = /(?:^| )(?:в комнате|во|в|на) (.+)$/.exec(text);
  const areaText = place?.[1] ?? stationRoom ?? '';
  const hits = matchHomeLabel(areas, areaText, a => [a.name, a.area_id, ...(a.aliases ?? [])]);
  return { subject: place ? text.slice(0, place.index).trim() : text, hits, explicit: !!place };
}

function voice(outcome: HomeTurnOutcome, action: 'turn_on' | 'turn_off', name: string): string {
  const on = action === 'turn_on';
  if (outcome === 'executed') return on ? `Включила ${name}` : `Выключила ${name}`;
  if (outcome === 'no_op') return on ? `${name} уже горит` : `${name} уже выключен`;
  if (outcome === 'unconfirmed') return on ? `Не уверена, что ${name} включился` : `Не уверена, что ${name} выключился`;
  return `${name} не отвечает`;
}

/**
 * Разобрать фразу и, если цель одна, выполнить ровно один вызов.
 * Пусто, несколько целей, опасное имя и сбой каталога — текст без вызова.
 */
export async function dispatchHome(text: string, stationRoom: string | null, deps: HomeDispatchDeps, opts: HomeTurnOptions = {}): Promise<HomeTurnResult | null> {
  const t0 = (deps.now ?? Date.now)();
  const parsed = parseHomeCommand(text);
  if (!parsed && !opts.choice) return null;
  const fail = (outcome: HomeTurnOutcome, answer: string): HomeTurnResult => ({ outcome, text: answer, ms: (deps.now ?? Date.now)() - t0 });
  const action = opts.choice?.action ?? parsed!.action;
  const asked = parsed?.rest ?? '';
  if (!opts.choice && (!asked || DANGER.test(asked) || /(?:^| )(?:и|или|либо|затем|потом|если|когда|не|все|оба)(?: |$)/.test(asked))) {
    return fail('rejected', 'Назови одну лампу и комнату. Команду не отправляла.');
  }

  let catalog: HaCatalog;
  let states: HaEntityState[];
  try {
    [catalog, states] = await Promise.all([deps.catalog(), deps.states()]);
  } catch {
    return fail('unavailable', 'Дом сейчас недоступен, команду не отправляла.');
  }

  const targets = controllableTargets(catalog, states);
  const scope = homeScope(catalog.areas, asked, stationRoom);
  const subject = opts.choice?.subject ?? (scope.subject || 'свет');
  const general = /^(?:свет|лампу|лампа|освещение)$/.test(subject);
  const acrossAreas = opts.choice?.acrossAreas === true || (!opts.choice && !scope.explicit && !general);
  if (!opts.choice && !acrossAreas && scope.hits.length !== 1) {
    const candidates = scope.hits.length ? scope.hits : catalog.areas;
    const choices = candidates.slice(0, 3).filter(a => matchHomeLabel(candidates, a.name, x => [x.name]).length === 1)
      .map(a => ({ label: a.name, areaId: a.area_id, action, subject: scope.subject || 'свет' }));
    return { ...fail('clarify', `Уточни комнату${choices.length ? ': ' + choices.map(c => c.label.slice(0, 30)).join(', ') : ''}.`), choices };
  }
  const room = opts.choice ? opts.choice.areaId : scope.hits[0]?.area_id;
  if (opts.choice && !opts.choice.entity) {
    const areas = matchHomeLabel(catalog.areas, opts.choice.label, a => [a.name, ...(a.aliases ?? [])]);
    if (areas.length !== 1 || areas[0].area_id !== room) return fail('rejected', 'Выбор комнаты изменился. Назови её ещё раз.');
  }
  const pool = acrossAreas ? targets : targets.filter(t => t.areaId === room);
  const inRoom = opts.choice?.entity ? matchHomeLabel(pool, opts.choice.label, x => x.labels) :
    general ? pool : matchHomeLabel(pool, subject, t => t.labels);
  if (opts.choice?.entity && (inRoom.length !== 1 || inRoom[0].entity_id !== opts.choice.entity || inRoom[0].areaId !== room)) {
    return fail('rejected', 'Выбор лампы изменился. Назови её ещё раз.');
  }

  if (inRoom.length === 0) return fail('rejected', 'Такой лампы не нашла, ничего не включала.');
  if (inRoom.length > 1) {
    const choices = inRoom.slice(0, 3).flatMap(t => {
      const label = t.labels.find(name => matchHomeLabel(pool, name, x => x.labels).length === 1);
      return label ? [{ label, entity: t.entity_id, areaId: t.areaId, acrossAreas, action }] : [];
    });
    // Короткий ответ не должен выбрать одно из двух одинаковых имён,
    // в том числе если коллизия оказалась за пределом первых трёх вариантов.
    return choices.length
      ? { ...fail('clarify', `Несколько ламп. Какую: ${choices.map(c => c.label.slice(0, 35)).join(', ')}?`), choices }
      : fail('clarify', acrossAreas ? 'Несколько ламп с этим именем. Повтори команду с названием комнаты.' : 'Несколько ламп с одинаковыми именами. Уточни их названия в Home Assistant.');
  }

  const target = inRoom[0];
  const fresh = states.find((s) => s.entity_id === target.entity_id);
  if (!fresh || !['on', 'off'].includes(fresh.state)) {
    return { ...fail('unavailable', `${target.name} не отвечает`), entity: target.entity_id };
  }
  if (unsafeLightState(fresh.attributes)) {
    return fail('rejected', 'Группой или опасной нагрузкой не управляю.');
  }
  if (fresh.state === (action === 'turn_on' ? 'on' : 'off')) {
    return { outcome: 'no_op', text: voice('no_op', action, target.name), entity: target.entity_id, ms: (deps.now ?? Date.now)() - t0 };
  }
  if (opts.readOnly) return { ...fail('rejected', 'Тестовый режим: команду не отправляла.'), entity: target.entity_id };

  const opId = operationId();
  let result: HomeResult;
  try {
    const grant = Object.freeze({}) as CatalogLightGrant;
    grants.set(grant, { entity: target.entity_id, service: action, opId });
    result = await deps.call(target.entity_id, action, opId, grant);
  } catch {
    return { outcome: 'unconfirmed', text: voice('unconfirmed', action, target.name), entity: target.entity_id, operation_id: opId, ms: (deps.now ?? Date.now)() - t0 };
  }
  const outcome = result.outcome;
  return { outcome, text: outcome === 'rejected' ? 'Команду не отправляла.' : voice(outcome, action, target.name), entity: target.entity_id, operation_id: result.operation_id || opId, ms: (deps.now ?? Date.now)() - t0 };
}

/** Адаптер провайдера: каталог, свежие состояния и один вызов с тем же operation_id. */
export function providerDeps(home: HomeProvider & {
  readCatalog(budgetMs?: number, lightDetails?: boolean): Promise<HaCatalog>;
  restGet<T>(path: string, budgetMs?: number): Promise<T>;
  call(entityId: string, service: string, data: Record<string, unknown>, opId: string, budgetMs?: number, grant?: CatalogLightGrant): Promise<HomeResult>;
}, budgetMs?: number): HomeDispatchDeps {
  return {
    catalog: () => home.readCatalog(budgetMs, true),
    states: () => home.restGet<HaEntityState[]>('/api/states', budgetMs),
    call: (entityId, service, opId, grant) => home.call(entityId, service, {}, opId, budgetMs, grant),
  };
}

export type { HomeState };
// СВЕРКА 06.12.2026: сверен полностью — все 19 расхождений с dist-old/home_dispatch.js это снятые TS-аннотации; DANGER/NON_LIGHT/GENERIC_NAME/LIGHT_LABEL, lightNames с brightness/color_temp/rgbw/rgbww/white, controllableTargets, homeScope, consumeCatalogLightGrant и проверка readOnly совпадают с dist. Журнал: write 01:32:57 + 10 патчей до 03:38:30.
