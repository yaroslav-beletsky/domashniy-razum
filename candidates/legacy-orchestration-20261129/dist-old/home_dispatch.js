import { operationId } from './ops.js';
import { normText, stripAlice } from '../lanes/classifier.js';
/** Домены, которыми диспетчер вообще управляет. Всё остальное — отказ. */
export const CONTROLLABLE_DOMAINS = ['light'];
/**
 * Имя или сущность, которые нельзя включить голосом даже внутри switch/light:
 * замки, тревога, вода, сирены, розетки и прочие опасные нагрузки.
 */
const DANGER = /(lock|alarm|siren|water|valve|leak|flood|gas|boiler|heater|pump|socket|outlet|plug|замок|тревог|сирен|вод|клапан|протеч|потоп|газ|кот[её]л|насос|обогрев|розетк|вилк)/i;
const NON_LIGHT = /(?:^| )(?:вент[ие]лятор[а-я]*|вытяж[а-я]*|штор[а-я]*|жалюзи|кондиционер[а-я]*|нагревател[а-я]*|fan|fans|exhaust|blower|curtains?|blinds?|motor)(?= |$)/;
const GENERIC_NAME = /^(?:свет|лампа|освещение|light|lighting|lamp|канал|channel|реле|relay|переключатель|выключатель|switch|группа|group|устройство|device|нагрузка|load|неизвестно|unknown)(?: [0-9]+)?$/;
const LIGHT_CLASS = new Set(['light', 'lighting']);
const LIGHT_LABEL = 'voice_light'; // optional HA entity label ID; never inherited from device/area
const grants = new WeakMap();
export function consumeCatalogLightGrant(grant, entity, service, opId) {
    if (!grant)
        return false;
    const binding = grants.get(grant);
    grants.delete(grant);
    return binding?.entity === entity && binding.service === service && binding.opId === opId;
}
const norm = (s) => normText(String(s ?? ''));
const stem = (s) => s.replace(/^([а-я]{3,}?)(?:ою|ею|ая|ую|ой|яя|юю|ей|ье|ья|а|е|у|ы|и|ю|я)$/u, '$1');
const inflected = (s) => norm(s).split(' ').map(stem).join(' ');
/** Целый label (не substring/префикс имени вроде «бра» в «брат»). */
export function matchHomeLabel(values, text, labels) {
    const key = norm(text);
    if (!key)
        return [];
    // Не отдаём приоритет точному варианту: он может совпадать с падежом
    // другого устройства. Такая коллизия тоже требует уточнения.
    return values.filter(v => labels(v).some(l => inflected(l) === inflected(key)));
}
const ON = /^(включи|включить|зажги|зажечь)$/;
const OFF = /^(выключи|выключить|погаси|погасить)$/;
/** «включи свет» / «выключи торшер в кабинете» → действие и остаток. null — не команда света. */
export function parseHomeCommand(text) {
    const words = stripAlice(norm(text)).split(' ').filter(Boolean);
    if (!words.length)
        return null;
    const head = ON.test(words[0]) ? 'turn_on' : OFF.test(words[0]) ? 'turn_off' : null;
    const tail = ON.test(words.at(-1) ?? '') ? 'turn_on' : OFF.test(words.at(-1) ?? '') ? 'turn_off' : null;
    const action = head ?? tail;
    if (!action)
        return null;
    const rest = (head ? words.slice(1) : words.slice(0, -1)).join(' ').trim();
    return { action, rest };
}
export function unsafeLightState(attributes) {
    // friendly_name may be composed with the shared device name by HA.
    return attributes?.entity_id !== undefined || vetoClass(attributes?.device_class);
}
function vetoClass(value) {
    const cls = norm(value);
    return !!cls && !LIGHT_CLASS.has(cls);
}
function lightNames(entity, computedName, attributes) {
    const ownNames = [entity.name, entity.original_name, ...(entity.aliases ?? [])]
        .filter((value) => typeof value === 'string' && !!norm(value));
    const id = entity.entity_id.slice('light.'.length);
    const classes = [entity.device_class, entity.original_device_class, attributes?.device_class];
    if (unsafeLightState(attributes) || classes.some(vetoClass) ||
        [id, ...ownNames].map(norm).some(name => NON_LIGHT.test(name) || DANGER.test(name)))
        return null;
    const aliases = (entity.aliases ?? []).filter((value) => typeof value === 'string' && !!norm(value));
    const primary = entity.name?.trim() || entity.original_name?.trim() || computedName;
    const modes = attributes?.supported_color_modes;
    const hasLightMode = Array.isArray(modes) && modes.some(mode => ['brightness', 'color_temp', 'hs', 'xy', 'rgb', 'rgbw', 'rgbww', 'white'].includes(mode));
    const labels = [...new Set([primary, ...aliases].filter((name) => typeof name === 'string' && /\p{L}/u.test(name) && !GENERIC_NAME.test(norm(name))))];
    if (!labels.length && !hasLightMode && !classes.some(cls => LIGHT_CLASS.has(norm(cls))) && !entity.labels?.includes(LIGHT_LABEL))
        return null;
    // Do not revive the integration's old name after an HA user rename.
    return labels;
}
/** Управляемые цели каталога: только light без опасных имён, в известной зоне. */
export function controllableTargets(catalog, states = []) {
    const areas = new Map(catalog.areas.map(a => [a.area_id, a]));
    const devices = new Map(catalog.devices.map((d) => [d.id, d]));
    const actuatorCounts = new Map();
    for (const e of catalog.entities) {
        if (e.device_id && /^(?:light|switch|fan|cover|climate|lock|siren|valve|humidifier|water_heater)\./.test(e.entity_id)) {
            actuatorCounts.set(e.device_id, (actuatorCounts.get(e.device_id) ?? 0) + 1);
        }
    }
    const attributes = new Map(states.map(s => [s.entity_id, s.attributes]));
    const out = [];
    for (const e of catalog.entities) {
        if (e.disabled_by || e.entity_category || !/^light\.[a-z0-9_]+$/.test(e.entity_id))
            continue;
        const device = e.device_id ? devices.get(e.device_id) : undefined;
        if ((e.device_id && !device) || device?.disabled_by)
            continue;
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
        if (!labels)
            continue;
        out.push({
            entity_id: e.entity_id,
            name: labels[0] ?? 'свет', areaId: room?.area_id ?? null, labels,
        });
    }
    return out;
}
/** Явно сказанная, но неизвестная/неоднозначная комната не заменяется своей. */
export function homeScope(areas, text, stationRoom) {
    const place = /(?:^| )(?:в комнате|во|в|на) (.+)$/.exec(text);
    const areaText = place?.[1] ?? stationRoom ?? '';
    const hits = matchHomeLabel(areas, areaText, a => [a.name, a.area_id, ...(a.aliases ?? [])]);
    return { subject: place ? text.slice(0, place.index).trim() : text, hits, explicit: !!place };
}
function voice(outcome, action, name) {
    const on = action === 'turn_on';
    if (outcome === 'executed')
        return on ? `Включила ${name}` : `Выключила ${name}`;
    if (outcome === 'no_op')
        return on ? `${name} уже горит` : `${name} уже выключен`;
    if (outcome === 'unconfirmed')
        return on ? `Не уверена, что ${name} включился` : `Не уверена, что ${name} выключился`;
    return `${name} не отвечает`;
}
/**
 * Разобрать фразу и, если цель одна, выполнить ровно один вызов.
 * Пусто, несколько целей, опасное имя и сбой каталога — текст без вызова.
 */
export async function dispatchHome(text, stationRoom, deps, opts = {}) {
    const t0 = (deps.now ?? Date.now)();
    const parsed = parseHomeCommand(text);
    if (!parsed && !opts.choice)
        return null;
    const fail = (outcome, answer) => ({ outcome, text: answer, ms: (deps.now ?? Date.now)() - t0 });
    const action = opts.choice?.action ?? parsed.action;
    const asked = parsed?.rest ?? '';
    if (!opts.choice && (!asked || DANGER.test(asked) || /(?:^| )(?:и|или|либо|затем|потом|если|когда|не|все|оба)(?: |$)/.test(asked))) {
        return fail('rejected', 'Назови одну лампу и комнату. Команду не отправляла.');
    }
    let catalog;
    let states;
    try {
        [catalog, states] = await Promise.all([deps.catalog(), deps.states()]);
    }
    catch {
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
        if (areas.length !== 1 || areas[0].area_id !== room)
            return fail('rejected', 'Выбор комнаты изменился. Назови её ещё раз.');
    }
    const pool = acrossAreas ? targets : targets.filter(t => t.areaId === room);
    const inRoom = opts.choice?.entity ? matchHomeLabel(pool, opts.choice.label, x => x.labels) :
        general ? pool : matchHomeLabel(pool, subject, t => t.labels);
    if (opts.choice?.entity && (inRoom.length !== 1 || inRoom[0].entity_id !== opts.choice.entity || inRoom[0].areaId !== room)) {
        return fail('rejected', 'Выбор лампы изменился. Назови её ещё раз.');
    }
    if (inRoom.length === 0)
        return fail('rejected', 'Такой лампы не нашла, ничего не включала.');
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
    if (opts.readOnly)
        return { ...fail('rejected', 'Тестовый режим: команду не отправляла.'), entity: target.entity_id };
    const opId = operationId();
    let result;
    try {
        const grant = Object.freeze({});
        grants.set(grant, { entity: target.entity_id, service: action, opId });
        result = await deps.call(target.entity_id, action, opId, grant);
    }
    catch {
        return { outcome: 'unconfirmed', text: voice('unconfirmed', action, target.name), entity: target.entity_id, operation_id: opId, ms: (deps.now ?? Date.now)() - t0 };
    }
    const outcome = result.outcome;
    return { outcome, text: outcome === 'rejected' ? 'Команду не отправляла.' : voice(outcome, action, target.name), entity: target.entity_id, operation_id: result.operation_id || opId, ms: (deps.now ?? Date.now)() - t0 };
}
/** Адаптер провайдера: каталог, свежие состояния и один вызов с тем же operation_id. */
export function providerDeps(home, budgetMs) {
    return {
        catalog: () => home.readCatalog(budgetMs, true),
        states: () => home.restGet('/api/states', budgetMs),
        call: (entityId, service, opId, grant) => home.call(entityId, service, {}, opId, budgetMs, grant),
    };
}
