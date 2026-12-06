import type { HaDevice, HaEntity } from './ha.js';
import type { HomeState } from './types.js';

const DENIED_DOMAINS = new Set(['lock', 'alarm_control_panel', 'siren', 'climate', 'water_heater', 'script', 'scene', 'automation', 'update', 'person', 'device_tracker', 'camera', 'image', 'notify']);
const DENIED_CLASSES = new Set(['lock', 'alarm', 'garage', 'garage_door', 'heat', 'router', 'vehicle', 'presence', 'occupancy']);
const PRIVATE_STATE = /(?:^|[^\p{L}\p{N}])(?:presence|occupancy|latitude|longitude|location|coordinates?|присутств\p{L}*|координат\p{L}*|местоположени\p{L}*|геолокаци\p{L}*|широт\p{L}*|долгот\p{L}*)(?=$|[^\p{L}\p{N}])/iu;
export const privateHomeQuestion = (text: string): boolean => PRIVATE_STATE.test(text) || /(?:\bwho is home\b|(?:кто|есть ли кто)(?:\s+сейчас)?\s+дома|дома\s+ли\s+\p{L}|где\s+(?:сейчас\s+)?(?:я|мы|он|она|человек|ребенок|ребёнок)(?=$|[^\p{L}\p{N}])|\b(?:person|device_tracker|camera|image|alarm_control_panel|lock|notify)\.[a-z0-9_]+)/iu.test(text);
const DENIED_NAMES = /(?:^|[^\p{L}\p{N}])(?:lock|alarm|siren|garage|vehicle|car|router|network|reboot|restart|update|automation|script|scene|зам[оы]к\p{L}*|замк\p{L}*|сигнализац\p{L}*|тревог\p{L}*|сирен\p{L}*|гараж\p{L}*|автомобил\p{L}*|роутер\p{L}*|маршрутизатор\p{L}*|сетев\p{L}*|перезагруз\p{L}*|обновлен\p{L}*|автоматизац\p{L}*|скрипт\p{L}*|сцен[ауы]\p{L}*)(?=$|[^\p{L}\p{N}])/iu;
const EQUIPMENT_NAMES = /(?:^|[^\p{L}\p{N}])(?:boiler|heater|heating|hvac|thermostat|кот[её]л\p{L}*|котл\p{L}*|обогрев\p{L}*|отоплен\p{L}*|климат\p{L}*|кондиционер\p{L}*|термостат\p{L}*)(?=$|[^\p{L}\p{N}])/iu;
const SENSOR_PRIVATE_NAMES = /(?:^|[^\p{L}\p{N}])(?:person|device[_ -]tracker|camera\p{L}*|image|alarm[_ -]control[_ -]panel|notify|locks?|alarms?|vehicles?|cars?|routers?|mikrotik|iphone\p{L}*|ipad\p{L}*|pixel|(?:smart)?phones?|телефон\p{L}*|смартфон\p{L}*|айфон\p{L}*|камер\p{L}*)(?=$|[^\p{L}\p{N}])/iu;

/** Fixed safety veto. Missing purpose is not in itself a veto. */
export function safetyDenied(id: string, entity?: HaEntity, device?: HaDevice, state?: { attributes?: Record<string, unknown> }, access: 'read' | 'write' = 'write'): boolean {
  const domain = id.split('.')[0];
  const telemetry = access === 'read' && domain === 'sensor';
  return DENIED_DOMAINS.has(domain) || !!state?.attributes && ('latitude' in state.attributes || 'longitude' in state.attributes) ||
    [entity?.device_class, entity?.original_device_class, device?.device_class, state?.attributes?.device_class].some(c => typeof c === 'string' &&
      (DENIED_CLASSES.has(c.toLowerCase()) || telemetry && SENSOR_PRIVATE_NAMES.test(c))) ||
    [id.split('.').slice(1).join('.'), entity?.name, entity?.original_name, ...(entity?.aliases ?? []), device?.name, device?.name_by_user,
      device?.model, device?.manufacturer, state?.attributes?.friendly_name].some(n => typeof n === 'string' &&
      (DENIED_NAMES.test(n) || PRIVATE_STATE.test(n) || /(?:^|[^\p{L}\p{N}])машин[аыуе](?=$|[^\p{L}\p{N}])/iu.test(n) ||
        (telemetry ? SENSOR_PRIVATE_NAMES : EQUIPMENT_NAMES).test(n)));
}

export type HomeAction = 'turn_on' | 'turn_off' | 'set_brightness' | 'set_color';
const POWER_DOMAINS = new Set(['light', 'switch', 'fan', 'media_player']);
export const supportsHomePowerDomain = (domain: string): boolean => POWER_DOMAINS.has(domain);
export const HOME_COLORS = {
  red: [255, 0, 0], green: [0, 255, 0], blue: [0, 0, 255], yellow: [255, 255, 0],
  white: [255, 255, 255], purple: [128, 0, 128], orange: [255, 128, 0],
} as const;
function colorMatches(a: Record<string, unknown> | undefined, rgb: readonly number[]): boolean {
  const near = (x: unknown, y: number) => typeof x === 'number' && Math.abs(x - y) <= 3;
  const mode = a?.color_mode;
  if (mode === 'hs' && Array.isArray(a?.hs_color)) {
    const [hue, saturation] = a.hs_color;
    if (typeof hue !== 'number' || typeof saturation !== 'number' || hue < 0 || hue > 360 || saturation < 0 || saturation > 100) return false;
    const [r, g, b] = rgb, max = Math.max(r, g, b), delta = max - Math.min(r, g, b);
    const degrees = delta === 0 ? 0 : (60 * (max === r ? (g - b) / delta : max === g ? 2 + (b - r) / delta : 4 + (r - g) / delta) + 360) % 360;
    const difference = Math.abs(hue - degrees);
    return near(saturation, 100 * delta / max) && (!delta || Math.min(difference, 360 - difference) <= 3);
  }
  // HA publishes a normalized rgb_color for xy and multi-channel color modes.
  // Do not infer the requested color from just `on` or brightness.
  const observed = a?.rgb_color;
  return Array.isArray(observed) && observed.length === 3 && rgb.every((v, i) => near(observed[i], v));
}
type Plan = { service: 'turn_on' | 'turn_off'; data: Record<string, unknown>; matches: (state: HomeState) => boolean };
export function guardHome(id: string, action: string, value: unknown, state: HomeState, entity?: HaEntity, device?: HaDevice): Plan | string {
  if (safetyDenied(id, entity, device, state)) return 'safety_denied';
  if (!/^[a-z_]+\.[a-z0-9_]+$/.test(id)) return 'not_found';
  const domain = id.split('.')[0];
  const a = state.attributes ?? {};
  if (a.entity_id !== undefined || domain === 'group') return 'unsupported_action';
  if (action === 'turn_on' || action === 'turn_off') {
    if (!supportsHomePowerDomain(domain)) return 'unsupported_action';
    if (value !== undefined) return 'invalid_action_data';
    if (domain === 'media_player' && !(Number(a.supported_features) & (action === 'turn_on' ? 128 : 256))) return 'unsupported_action';
    return { service: action, data: {}, matches: s => action === 'turn_on'
      ? (domain === 'media_player' ? ['on', 'idle', 'playing', 'paused', 'buffering'].includes(s.state) : s.state === 'on')
      : s.state === 'off' };
  }
  const modes = Array.isArray(a.supported_color_modes) ? a.supported_color_modes : [];
  if (domain !== 'light') return 'unsupported_action';
  if (action === 'set_brightness') {
    if (!modes.some(m => ['brightness', 'color_temp', 'hs', 'xy', 'rgb', 'rgbw', 'rgbww', 'white'].includes(m))) return 'unsupported_action';
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) return 'invalid_action_data';
    const level = Math.round(value * 255 / 100);
    return { service: 'turn_on', data: { brightness: level }, matches: s => s.state === 'on' && s.attributes?.brightness === level };
  }
  if (action === 'set_color') {
    if (!modes.some(m => ['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(m))) return 'unsupported_action';
    if (typeof value !== 'string' || !Object.hasOwn(HOME_COLORS, value)) return 'invalid_action_data';
    const rgb = HOME_COLORS[value as keyof typeof HOME_COLORS];
    return { service: 'turn_on', data: { rgb_color: [...rgb] }, matches: s => s.state === 'on' && colorMatches(s.attributes, rgb) };
  }
  return 'unsupported_action';
}
