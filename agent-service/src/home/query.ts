// home.query — чтение конфигурации дома «на лету» из Home Assistant, чтобы
// модель не угадывала комнаты, устройства и состояния. Через общий HA-клиент
// (HOME_HA_URL + файл HOME_HA_TOKEN_FILE): состояния — REST GET /api/states,
// каталог комнат/устройств (реестры) — read-only список по authenticated-сокету
// (в REST API HA реестров нет). Локального списка устройств нет. Чтение ограничено
// HOME_READ_DOMAINS; записи остаются только в guardHome (turn_on/turn_off по
// точному entity_id) — этот модуль их не делает вовсе. Каталог кэшируется на 15 с,
// состояния — никогда. Модель получает сокращённую полезную нагрузку: имя, комната,
// домен, состояние, единица и один важный атрибут.
import { config } from '../config.js';
import { getHaHomeProvider, type HaArea, type HaCatalog, type HaDevice } from './ha.js';
import { safetyDenied } from './guard.js';

export type { HaArea, HaDevice, HaCatalog } from './ha.js';

/** Домены, которые модель имеет право читать. */
export const HOME_READ_DOMAINS = ['sensor', 'binary_sensor', 'light', 'switch', 'cover', 'weather'] as const;
/** Из них фильтр `domain` в аргументах (weather читается, но не фильтруется). */
export const HOME_QUERY_DOMAINS = ['sensor', 'binary_sensor', 'light', 'switch', 'cover'] as const;
export const HOME_QUERY_CATALOG_TTL_MS = 15_000;
/** Больше N совпавших состояний — неоднозначно: модель уточняет, а не выбирает. */
export const HOME_QUERY_MAX_STATES = 5;
const MAX_DEVICES = 20;
const MAX_ENTITIES = 8;
const MAX_CANDIDATES = 8;
const MAX_AREAS = 40;
/** Каталог для state — вспомогательный: не тратим на него весь бюджет. */
const CATALOG_MS = 1_500;
/** Категории сущностей, которых нет в списке устройств: диагностика и настройка. */
const LIST_SKIP_CATEGORIES = ['diagnostic', 'config'];

export interface HaEntityState { entity_id: string; state: string; attributes?: Record<string, unknown> }
export type HomeQueryWhat = 'areas' | 'devices' | 'state';
export interface HomeQueryArgs { what: HomeQueryWhat; area?: string; name?: string; domain?: string }
export type HomeQueryOutcome = 'ok' | 'empty' | 'ambiguous' | 'rejected' | 'unavailable';
export interface HomeQueryResult {
  ok: boolean;
  outcome: HomeQueryOutcome;
  /** JSON-строка для модели — как у остальных инструментов реестра. */
  text: string;
  /** Голосовая форма для прямого ответа при нехватке времени. */
  voice?: string;
  ms: number;
  /** Сводка для audit: счётчики и entity_id, без атрибутов. */
  summary: { matches?: number; entities?: string[]; reason?: string };
}
export interface HomeQueryOptions {
  /** Production queries must have the registry before disclosing a target. */
  requireCatalog?: boolean;
  /** Свежие состояния: REST GET /api/states (HaHomeProvider.restGet), без кэша. */
  states: (budgetMs: number) => Promise<HaEntityState[]>;
  /** Каталог HA — реестры комнат, устройств и сущностей (HaHomeProvider.readCatalog). */
  catalog: (budgetMs: number) => Promise<HaCatalog>;
  catalogTtlMs?: number;
  now?: () => number;
}

interface Catalog { at: number; areas: HaArea[]; devices: HaDevice[]; entities: HaCatalog['entities']; error?: string }
/** Сущность из реестра сущностей: устройство (если есть) и комната. */
interface RegistryEntry { entity_id: string; device?: HaDevice; area_id?: string; category?: string; registryName?: string }
interface Row { entity_id: string; domain: string; name: string; state: string; unit?: string; extra?: Record<string, number>; area_id?: string; area?: string; device_id?: string; device?: string; deviceClass?: string }
type Base = { what: HomeQueryWhat; area?: string; name?: string; domain?: string };

const norm = (s: unknown): string => String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();
const asArray = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const isReadDomain = (domain: string): boolean => (HOME_READ_DOMAINS as readonly string[]).includes(domain);
const deviceName = (d: HaDevice): string => String(d.name_by_user || d.name || d.id);
const nameFromId = (id: string): string => id.split('.').slice(1).join('.').replace(/_/g, ' ');
const friendlyName = (s: HaEntityState): string => (typeof s?.attributes?.friendly_name === 'string' && s.attributes.friendly_name.trim() ? s.attributes.friendly_name.trim() : '');
const areaQuery = (s: string): string => norm(s).replace(/^(?:во?|на|из|для|к|о|об|в комнате)\s+/, '');
/** Основа слова для падежей: «в спальне» → «спальня», «в детской» → «детская». */
const stem = (s: string): string => (s.length >= 5 ? s.slice(0, -2) : s);
function sameWord(a: string, b: string): boolean { return a === b || (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a) || (stem(a).length >= 3 && stem(b).length >= 3 && (stem(a).startsWith(stem(b)) || stem(b).startsWith(stem(a)))))); }
function variants(a: HaArea): string[] { return [...new Set([norm(a.name), norm(a.area_id), ...(a.aliases ?? []).map(norm)])].filter(Boolean); }
/** Текст упоминает слово q (по словам, с падежами): «в спальне», «CO2 спальни». */
function mentionsWord(text: string, q: string): boolean {
  if (!q || norm(text).includes(q)) return Boolean(q);
  return norm(text).split(' ').some(w => w.length >= 3 && sameWord(w, q));
}
/** Имя сущности упоминает комнату: однословные варианты — по словам с падежами
 *  («CO2 спальни» → Спальня), многословные — только целой фразой. */
function mentionsArea(entityName: string, area: HaArea): boolean {
  const n = norm(entityName);
  return variants(area).some(v => v.length >= 3 && (v.includes(' ') ? n.includes(v) : n.split(' ').some(w => w.length >= 3 && sameWord(w, v))));
}

/** Комната по аргументу: точное имя/id/алиас → единственная совпавшая основа
 *  слова («в спальне» → «Спальня») → единственное совпадение по началу слова.
 *  Несколько претендентов — candidates: модель уточняет. */
function resolveArea(areas: HaArea[], query: string): { area?: HaArea; candidates?: HaArea[] } {
  const q = areaQuery(query);
  const exact = areas.filter(a => variants(a).includes(q));
  if (exact.length) return exact.length === 1 ? { area: exact[0] } : { candidates: exact };
  if (q.length < 3) return {};
  const stemEq = areas.filter(a => variants(a).some(v => stem(v) === stem(q)));
  if (stemEq.length) return stemEq.length === 1 ? { area: stemEq[0] } : { candidates: stemEq };
  const partial = areas.filter(a => variants(a).some(v => v.length >= 3 && sameWord(q, v)));
  return partial.length === 1 ? { area: partial[0] } : { candidates: partial };
}

/** Один важный атрибут: батарея, иначе температура климата/погоды. Остальные не отдаём. */
function importantAttribute(domain: string, a: Record<string, unknown>): Record<string, number> | undefined {
  const num = (v: unknown): number | undefined => {
    if (typeof v !== 'number' && !(typeof v === 'string' && v.trim())) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const battery = num(a.battery) ?? num(a.battery_level);
  if (battery !== undefined) return { battery };
  const t = num(domain === 'climate' ? a.current_temperature : a.temperature);
  return t !== undefined ? { temperature: t } : undefined;
}

/** Русское слово ↔ device_class HA: «температура» находит и Temperature. */
const DEVICE_CLASS_WORDS: Record<string, string> = {
  'температура': 'temperature', 'влажность': 'humidity', 'давление': 'pressure', 'освещенность': 'illuminance',
  'движение': 'motion', 'батарея': 'battery', 'батарейка': 'battery', 'заряд': 'battery',
  'мощность': 'power', 'энергия': 'energy', 'напряжение': 'voltage',
};

function buildRows(states: HaEntityState[], areas: HaArea[], reg: Map<string, RegistryEntry>): Row[] {
  // Длинные варианты первыми: «спальня детская» точнее, чем «спальня».
  const named = [...areas].sort((x, y) => variants(y).join().length - variants(x).join().length);
  const rows: Row[] = [];
  for (const s of states) {
    const entity_id = String(s?.entity_id ?? '');
    const domain = entity_id.split('.')[0];
    if (!isReadDomain(domain)) continue;
    const a = s.attributes ?? {};
    const name = friendlyName(s) || nameFromId(entity_id);
    const entry = reg.get(entity_id);
    const device = entry?.device;
    // Комната из реестра; без неё — по имени сущности.
    const area = (entry?.area_id ? areas.find(x => x.area_id === entry.area_id) : undefined) ?? named.find(x => mentionsArea(name, x));
    rows.push({ entity_id, domain, name, state: String(s.state ?? ''), unit: typeof a.unit_of_measurement === 'string' ? a.unit_of_measurement : undefined,
      extra: importantAttribute(domain, a), area_id: area?.area_id, area: area?.name, device_id: device?.id, device: device ? deviceName(device) : undefined,
      deviceClass: typeof a.device_class === 'string' ? a.device_class : undefined });
  }
  return rows.sort((x, y) => x.entity_id.localeCompare(y.entity_id));
}

function matchesName(r: Row, query: string): boolean {
  const q = norm(query);
  if (!q) return true;
  if ([r.name, nameFromId(r.entity_id), r.device ?? ''].some(h => norm(h).includes(q))) return true;
  const dc = DEVICE_CLASS_WORDS[q];
  // «температура» находит и климат с current_temperature, а не только сенсоры.
  if (dc === 'temperature' && r.extra?.temperature !== undefined) return true;
  return dc !== undefined && dc === r.deviceClass;
}

const UNIT_SPEECH: Record<string, string> = {
  '%': '%', 'гПа': ' гектопаскалей', 'hPa': ' гектопаскалей',
  'мм рт. ст.': ' миллиметров ртутного столба', 'лк': ' люкс', 'lx': ' люкс', 'ppm': ' ppm', 'Вт': ' ватт', 'W': ' ватт',
  'кВт': ' киловатт', 'kW': ' киловатт', 'кВт⋅ч': ' киловатт-часов', 'kWh': ' киловатт-часов', 'В': ' вольт', 'V': ' вольт',
  'А': ' ампер', 'A': ' ампер', 'м/с': ' метров в секунду', 'м³': ' кубометров', 'л': ' литров',
};
const STATE_SPEECH: Record<string, string> = {
  open: 'открыто', closed: 'закрыто', opening: 'открывается', closing: 'закрывается', unavailable: 'недоступно', unknown: 'неизвестно',
  heat: 'обогрев', cool: 'охлаждение', auto: 'авто', dry: 'осушение', fan_only: 'вентиляция', home: 'дома', away: 'не дома',
};
/** Температура с согласованием: «21 градус», «23.19 градуса», «25 градусов». */
function degrees(state: string): string {
  const n = Number(state);
  const d10 = Math.abs(n) % 10;
  const d100 = Math.abs(n) % 100;
  const word = !Number.isInteger(n) || (d10 >= 2 && d10 <= 4 && (d100 < 12 || d100 > 14)) ? 'градуса' : d10 === 1 && d100 !== 11 ? 'градус' : 'градусов';
  return `${state} ${word}`;
}
function speech(r: Row): string {
  if (r.state === 'on' || r.state === 'off') {
    if (r.domain === 'binary_sensor') return r.state === 'on' ? 'сработал' : 'покой';
    return r.state === 'on' ? 'включено' : 'выключено';
  }
  if (STATE_SPEECH[r.state]) return STATE_SPEECH[r.state];
  if (r.unit === '°C' || r.unit === '℃') return `${degrees(r.state)} по Цельсию`;
  if (r.unit === '°F') return `${degrees(r.state)} по Фаренгейту`;
  return `${r.state}${r.unit ? UNIT_SPEECH[r.unit] ?? ` ${r.unit}` : ''}`;
}
const clip = (s: string, limit: number): string => (s.length > limit ? `${s.slice(0, limit - 1)}…` : s);

export class HomeQuery {
  private catalog?: Catalog;
  constructor(private readonly options: HomeQueryOptions) {}

  /** Каталог areas/devices/entities с кэшем на TTL. Сбой запоминается на тот же TTL:
   * state-запрос продолжает работать по одним состояниям, areas/devices честно сообщают ошибку. */
  private async loadCatalog(budgetMs: number, required?: boolean): Promise<Catalog> {
    const now = this.options.now ?? Date.now;
    const ttl = this.options.catalogTtlMs ?? HOME_QUERY_CATALOG_TTL_MS;
    if (this.catalog && now() - this.catalog.at < ttl) {
      if (required && this.catalog.error) throw new Error(this.catalog.error);
      return this.catalog;
    }
    const budget = Math.max(1, Math.min(budgetMs, CATALOG_MS));
    try {
      const c = await this.options.catalog(budget);
      this.catalog = {
        at: now(),
        areas: asArray(c?.areas).filter(a => typeof a?.area_id === 'string' && typeof a.name === 'string'),
        devices: asArray(c?.devices).filter(d => typeof d?.id === 'string' && !d.disabled_by),
        entities: asArray(c?.entities).filter(e => typeof e?.entity_id === 'string' && !e.disabled_by),
      };
    } catch (e) {
      this.catalog = { at: now(), areas: [], devices: [], entities: [], error: reasonOf(e) };
    }
    if (required && this.catalog.error) throw new Error(this.catalog.error);
    return this.catalog;
  }
  /** Реестр сущностей → устройство и комната каждой сущности. Комната сущности
   * важнее комнаты устройства (как в HA); сущности отключённых устройств отбрасываются. */
  private registry(catalog: Catalog): Map<string, RegistryEntry> {
    const byId = new Map(catalog.devices.map(d => [d.id, d]));
    const m = new Map<string, RegistryEntry>();
    for (const e of catalog.entities) {
      const device = e.device_id ? byId.get(e.device_id) : undefined;
      if (e.device_id && !device) continue;
      m.set(e.entity_id, {
        entity_id: e.entity_id, ...(device ? { device } : {}),
        area_id: e.area_id || device?.area_id || undefined, category: e.entity_category ?? undefined,
        registryName: e.name || e.original_name || undefined,
      });
    }
    return m;
  }
  private async states(budgetMs: number): Promise<HaEntityState[]> {
    return asArray(await this.options.states(budgetMs)) as HaEntityState[];
  }

  async run(args: HomeQueryArgs, budgetMs: number): Promise<HomeQueryResult> {
    const t0 = Date.now();
    const left = () => Math.max(1, budgetMs - (Date.now() - t0));
    try {
      if (args.what === 'areas') return this.areas(await this.loadCatalog(left(), true), Date.now() - t0);
      if (args.what === 'devices') return await this.devices(args, left, t0);
      return await this.state(args, left, t0);
    } catch (e) {
      const reason = reasonOf(e);
      return {
        ok: false, outcome: 'unavailable', ms: Date.now() - t0, summary: { reason }, voice: 'Умный дом сейчас не отвечает',
        text: JSON.stringify({ ok: false, outcome: 'unavailable', reason, hint: 'Home Assistant недоступен: скажи об этом честно, значения не выдумывай' }),
      };
    }
  }

  private areas(catalog: Catalog, ms: number): HomeQueryResult {
    const counts = new Map<string, number>();
    for (const d of catalog.devices) if (d.area_id) counts.set(d.area_id, (counts.get(d.area_id) ?? 0) + 1);
    const list = [...catalog.areas].sort((a, b) => a.name.localeCompare(b.name, 'ru')).map(a => ({ name: a.name, id: a.area_id, devices: counts.get(a.area_id) ?? 0 }));
    return {
      ok: true, outcome: list.length ? 'ok' : 'empty', ms, summary: { matches: list.length },
      text: JSON.stringify({ ok: true, what: 'areas', areas: list.slice(0, MAX_AREAS), ...(list.length > MAX_AREAS ? { more: list.length - MAX_AREAS } : {}) }),
    };
  }

  private async devices(args: HomeQueryArgs, left: () => number, t0: number): Promise<HomeQueryResult> {
    const ms = Date.now() - t0;
    const catalog = await this.loadCatalog(left(), true);
    const reg = this.registry(catalog);
    const base: Base = { what: 'devices', area: args.area, name: args.name, domain: args.domain };
    let scope = catalog.devices;
    let area: HaArea | undefined;
    if (args.area) {
      const r = resolveArea(catalog.areas, args.area);
      if (r.candidates?.length) return areaCandidates(base, r.candidates, ms);
      if (!r.area) return emptyResult(base, catalog.areas, ms);
      area = r.area;
      scope = scope.filter(d => d.area_id === area!.area_id);
      base.area = area.name;
    }
    // В боевом маршруте нужны и свежие состояния: там может быть защитный
    // класс или имя, которого ещё нет в реестре.
    let states: HaEntityState[] = [];
    try { states = await this.states(left()); } catch (error) { if (this.options.requireCatalog) throw error; }
    const names = new Map(states.map(s => [String(s?.entity_id ?? ''), friendlyName(s)]));
    const stateById = new Map(states.map(s => [s.entity_id, s]));
    const entities = new Map(catalog.entities.map(e => [e.entity_id, e]));
    const nameOf = (id: string): string => names.get(id) || reg.get(id)?.registryName || nameFromId(id);
    const q = norm(args.name);
    const entityOk = (id: string): boolean => { const d = id.split('.')[0]; return isReadDomain(d) && (!args.domain || d === args.domain); };
    const listed = (id: string): boolean => !LIST_SKIP_CATEGORIES.includes(reg.get(id)?.category ?? '');
    const entityWanted = (id: string): boolean => entityOk(id) && listed(id) && (!q || norm(nameOf(id)).includes(q));
    // Сущность в комнате, если так говорит реестр (у сущности или у её устройства);
    // без комнаты в реестре (например, template-сенсор) — по имени («CO2 спальни»).
    const inArea = (id: string): boolean => !area || reg.get(id)?.area_id === area.area_id || (!reg.get(id)?.area_id && mentionsArea(nameOf(id), area));
    const groups = new Map<string, { name: string; ids: string[] }>();
    const ids = [...new Set([...reg.keys(), ...states.map(s => String(s?.entity_id ?? ''))])].sort();
    for (const id of ids) {
      const device = reg.get(id)?.device;
      const entity = entities.get(id);
      if ((entity?.device_id && !device) || safetyDenied(id, entity, device, stateById.get(id), 'read')) continue;
      // Имя устройства совпало («климат») — показываем все его сущности, иначе только совпавшие по имени.
      const deviceHit = Boolean(q && device && norm(deviceName(device)).includes(q));
      if (!inArea(id) || !(deviceHit ? entityOk(id) && listed(id) : entityWanted(id))) continue;
      const key = device ? device.id : '';
      const g = groups.get(key) ?? { name: device ? deviceName(device) : 'прочее (без устройства)', ids: [] };
      g.ids.push(id);
      groups.set(key, g);
    }
    // Устройства без сущностей (или вне доменов чтения) в список не попадают — модели нечего с ними делать.
    const out = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru')).map(g => ({
      name: g.name, area: area?.name ?? null,
      entities: g.ids.slice(0, MAX_ENTITIES).map(id => ({ name: nameOf(id), domain: id.split('.')[0], entity_id: id })),
      ...(g.ids.length > MAX_ENTITIES ? { more: g.ids.length - MAX_ENTITIES } : {}),
    }));
    if (!out.length) return emptyResult(base, catalog.areas, ms);
    return {
      ok: true, outcome: 'ok', ms: Date.now() - t0, summary: { matches: out.length },
      ...(area && out.length <= 3 ? { voice: clip(out.map(d => d.entities.map(e => e.name).join(', ')).join('; '), 240) } : {}),
      text: JSON.stringify({ ok: true, ...base, devices: out.slice(0, MAX_DEVICES),
        ...(out.length > MAX_DEVICES ? { more: out.length - MAX_DEVICES, hint: 'сузь запрос: укажи area, name или domain' } : {}) }),
    };
  }

  private async state(args: HomeQueryArgs, left: () => number, t0: number): Promise<HomeQueryResult> {
    const ms = () => Date.now() - t0;
    // Состояния — обязательные и всегда свежие; каталог грузится параллельно и
    // с укороченным бюджетом: его потеря не должна съесть время state-запроса.
    const [states, catalog] = await Promise.all([this.states(left()), this.loadCatalog(left(), this.options.requireCatalog)]);
    const areas = catalog.areas;
    const reg = this.registry(catalog);
    const entities = new Map(catalog.entities.map(e => [e.entity_id, e]));
    let rows = buildRows(states.filter(s => {
      const entity = entities.get(s.entity_id);
      const device = reg.get(s.entity_id)?.device;
      return !(entity?.device_id && !device) && !safetyDenied(s.entity_id, entity, device, s, 'read');
    }), areas, reg);
    // Без имени диагностика и настройка (lqi/rssi, батарея) в выдачу не попадают —
    // как в списке устройств; по имени они находятся.
    if (!args.name) rows = rows.filter(x => !LIST_SKIP_CATEGORIES.includes(reg.get(x.entity_id)?.category ?? ''));
    if (args.domain) rows = rows.filter(r => r.domain === args.domain);
    const base: Base = { what: 'state', area: args.area, name: args.name, domain: args.domain };
    let area: HaArea | undefined;
    if (args.area) {
      const r = resolveArea(areas, args.area);
      if (r.candidates?.length) return areaCandidates(base, r.candidates, ms());
      if (r.area) { area = r.area; base.area = area.name; rows = rows.filter(x => x.area_id === area!.area_id); }
      else rows = rows.filter(x => mentionsWord(x.name, areaQuery(args.area!))); // комнаты нет в каталоге — по имени сущности
    }
    if (args.name) rows = rows.filter(x => matchesName(x, args.name!));
    if (!rows.length) return emptyResult(base, areas, ms());
    const devices = new Set(rows.map(x => x.device_id ?? x.entity_id));
    // Имя попало в несколько разных устройств — модель спрашивает, а не выбирает.
    if (args.name && devices.size > 1) return candidatesResult(base, rows, ms(), 'name_matches_several_devices', true);
    if (rows.length > HOME_QUERY_MAX_STATES) return candidatesResult(base, rows, ms(), 'too_many_matches', false);
    return {
      ok: true, outcome: 'ok', ms: ms(), summary: { matches: rows.length, entities: rows.map(x => x.entity_id) },
      voice: clip(rows.map(x => `${x.name}: ${speech(x)}`).join('; '), 300),
      text: JSON.stringify({ ok: true, ...base, states: rows.map(x => ({ name: x.name, area: x.area ?? null, domain: x.domain, state: x.state, ...(x.unit ? { unit: x.unit } : {}), ...(x.extra ?? {}) })) }),
    };
  }
}

function candidatesResult(base: Base, rows: Row[], ms: number, reason: string, byDevice: boolean): HomeQueryResult {
  const key = (r: Row): string => (byDevice ? r.device_id ?? r.entity_id : r.entity_id);
  const nameOf = (r: Row): string => (byDevice ? r.device ?? r.name : r.name);
  const list = [...new Map(rows.map(r => [key(r), byDevice ? { name: r.device ?? r.name, area: r.area ?? null } : { name: r.name, area: r.area ?? null, domain: r.domain }])).values()].slice(0, MAX_CANDIDATES);
  const total = new Set(rows.map(key)).size;
  // Вопрос голосом — его мозг произносит дословно, если модель не ответила текстом:
  // «Не поняла, что именно ты имеешь в виду: А, Б или В?». Комната — если запрос был без неё.
  const variants = [...new Set(rows.map(r => (r.area && r.area !== base.area ? `${nameOf(r)} (${r.area})` : nameOf(r))))].slice(0, 3);
  return {
    ok: true, outcome: 'ambiguous', ms, voice: clarifyVoice(variants), summary: { matches: total, entities: rows.slice(0, MAX_CANDIDATES).map(r => r.entity_id) },
    text: JSON.stringify({ ok: true, ...base, ambiguous: true, reason, candidates: list, ...(total > list.length ? { more: total - list.length } : {}),
      hint: 'однозначного ответа нет: спроси пользователя, что именно он имеет в виду, и назови 2–3 варианта из candidates; значения не называй и не выбирай сам' }),
  };
}
function clarifyVoice(variants: string[]): string {
  if (!variants.length) return 'Не поняла, что именно ты имеешь в виду';
  return `Не поняла, что именно ты имеешь в виду: ${variants.length > 1 ? `${variants.slice(0, -1).join(', ')} или ` : ''}${variants.at(-1)}?`;
}
function areaCandidates(base: Base, areas: HaArea[], ms: number): HomeQueryResult {
  const names = areas.slice(0, MAX_CANDIDATES).map(a => a.name);
  return {
    ok: true, outcome: 'ambiguous', ms, voice: clarifyVoice(names.slice(0, 3)), summary: { matches: areas.length },
    text: JSON.stringify({ ok: true, ...base, ambiguous: true, reason: 'area_matches_several', areas: names, hint: 'уточни комнату и повтори запрос' }),
  };
}
function emptyResult(base: Base, areas: HaArea[], ms: number): HomeQueryResult {
  const known = [...areas].sort((a, b) => a.name.localeCompare(b.name, 'ru')).slice(0, MAX_AREAS).map(a => a.name);
  return {
    ok: true, outcome: 'empty', ms, summary: { matches: 0 },
    text: JSON.stringify({ ok: true, ...base, empty: true, hint: known.length ? `ничего не нашла; известные комнаты: ${known.join(', ')}` : 'ничего не нашла' }),
  };
}

/** Техническая причина без сырого текста ошибки (только коды). */
function reasonOf(e: unknown): string {
  const m = e instanceof Error ? e.message : '';
  if (/^ha_[a-z0-9_]+$/.test(m)) return m;
  return e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'connect_failed';
}

/** Строгая валидация аргументов home.query по схеме дескриптора. */
export function parseHomeQueryArgs(args: unknown): { args: HomeQueryArgs } | { error: string } {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { error: 'аргументы должны быть объектом' };
  const o = args as Record<string, unknown>;
  const unknown = Object.keys(o).filter(k => !['what', 'area', 'name', 'domain'].includes(k));
  if (unknown.length) return { error: `лишние поля: ${unknown.join(',')}` };
  if (o.what !== 'areas' && o.what !== 'devices' && o.what !== 'state') return { error: 'what обязателен (areas|devices|state)' };
  // Необязательные строки: null/пустая/из пробелов = «не задано» (модель часто шлёт "").
  const out: HomeQueryArgs = { what: o.what };
  for (const f of ['area', 'name', 'domain'] as const) {
    const v = o[f];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string') return { error: `${f} должен быть строкой` };
    const s = v.trim().slice(0, 60);
    if (s) out[f] = s;
  }
  if (out.domain !== undefined && !(HOME_QUERY_DOMAINS as readonly string[]).includes(out.domain)) return { error: `неизвестный domain «${out.domain.slice(0, 40)}»` };
  if (o.what === 'state' && !out.area && !out.name && !out.domain) return { error: 'для state нужен хотя бы один из area, name, domain' };
  return { args: out };
}

/** Инструмент проецируется, только когда HA настроен (URL + файл токена). */
export function homeQueryAvailable(): boolean { return Boolean(config.homeHaUrl && config.homeHaTokenFile); }

let shared: HomeQuery | undefined;
export function getHomeQuery(): HomeQuery {
  return shared ??= new HomeQuery({
    requireCatalog: true,
    states: budgetMs => getHaHomeProvider().restGet<HaEntityState[]>('/api/states', budgetMs),
    catalog: budgetMs => getHaHomeProvider().readCatalog(budgetMs),
  });
}
