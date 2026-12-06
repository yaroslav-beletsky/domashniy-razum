// Управление устройствами Умного дома Яндекса через официальный Platform API
// (https://yandex.ru/dev/dialogs/smart-home/doc/ru/concepts/platform-protocol.html).
//
// Хост: https://api.iot.yandex.net, auth: Authorization: Bearer <OAuth токен>
// со scope iot:view + iot:control. Токен выдаётся OAuth-приложению владельца
// (одноразовая регистрация на oauth.yandex.ru, см. docs/smart-home-yandex.md),
// живёт год, обновляется по refresh_token. Кладётся в env QUASAR_IOT_TOKEN
// (файл secrets/agent/service.env). Не задан — инструмент честно отвечает,
// что умный дом не подключён.
//
// Почему не «чисто локально»: локального входа для IoT-директив у колонки нет
// (см. docs/glagol-protocol.md, раздел про smart_home) — команда всё равно
// исполняется на хабе (zigbee NCP колонки), но дорога к ней идёт через облако.
import { config } from "../config.js";
import { background } from '../background.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const API = "https://api.iot.yandex.net";

export interface YandexCapability {
  type: string;
  state?: { instance?: string; value?: unknown; last_updated?: number | string; updated_at?: number | string };
  parameters?: { instance?: string };
}

export interface YandexDevice {
  id: string;
  name: string;
  type: string;
  room?: string; // id комнаты
  roomName?: string; // имя комнаты (подставляем из rooms)
  state?: string; // online/offline/unreachable (если API отдаёт)
  skill_id?: string; // провайдер устройства (например YANDEX_IO)
  capabilities?: YandexCapability[];
}

interface YandexRoom {
  id: string;
  name: string;
}

/** Группа устройств (свет во всей квартире и т.п.) — управляется через /v1.0/groups/actions. */
export interface YandexGroup {
  id: string;
  name: string;
  aliases?: string[];
  room?: string;
  roomName?: string;
  capabilities?: YandexCapability[];
  devices?: { id: string }[];
}

export interface YandexScenario { id: string; name: string }

interface Household {
  at: number;
  devices: YandexDevice[];
  rooms: YandexRoom[];
  groups: YandexGroup[];
  scenarios: YandexScenario[];
}

let householdCache: Household | null = null;
let householdRefresh: Promise<Omit<Household, "at">> | null = null;
const FRESH_TTL_MS = 5 * 60_000;
let snapshotPath: string | undefined;
const owner = () => createHash('sha256').update(config.quasarIotToken).digest('hex');

/** Persist only discovery fields, never bearer/provider metadata. States are not persisted. */
function discoverySnapshot(h: Household): Household {
  const fields = (x: YandexDevice | YandexGroup) => ({ id: x.id, name: x.name, room: x.room, roomName: x.roomName,
    capabilities: x.capabilities?.map(c => ({ type: c.type, parameters: c.parameters?.instance ? { instance: c.parameters.instance } : undefined })) });
  return { at: h.at, rooms: h.rooms.map(r => ({ id: r.id, name: r.name })),
    devices: h.devices.map(d => ({ ...fields(d), type: d.type })), groups: h.groups.map(g => ({ ...fields(g), aliases: g.aliases })),
    scenarios: (h.scenarios ?? []).map(s => ({ id: s.id, name: s.name })) };
}

export function startYandexHouseholdCache(file = path.join(path.dirname(config.dbPath), 'yandex-household.json')): () => void {
  snapshotPath = file;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.owner === owner() && Number.isFinite(saved.household?.at) && Array.isArray(saved.household?.devices) && Array.isArray(saved.household?.groups) && Array.isArray(saved.household?.rooms)) {
      householdCache = discoverySnapshot(saved.household);
      fs.chmodSync(file, 0o600);
    }
  } catch { /* first boot or invalid snapshot: use network */ }
  const refresh = () => background(refreshHousehold(4000));
  refresh();
  const timer = setInterval(refresh, 2 * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

export function yandexHouseholdAge(): number {
  return householdCache ? Date.now() - householdCache.at : Infinity;
}

async function iotFetch(path: string, timeoutMs: number, init?: RequestInit): Promise<Response> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${config.quasarIotToken}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
    signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ").trim();
    throw new Error(`IoT API HTTP ${res.status}${body ? `: ${body}` : ""}`);
  }
  return res;
}

/** Five-minute fresh discovery; last-known-good survives outages indefinitely.
 * Old names/membership can be obsolete, so a miss requires forceFresh. Never
 * treat these cached capabilities as live state (especially for toggle).
 */
export async function yandexHousehold(timeoutMs: number, forceFresh = false): Promise<Omit<Household, "at">> {
  if (!forceFresh && householdCache) {
    if (yandexHouseholdAge() >= FRESH_TTL_MS) background(refreshHousehold(4000));
    const { devices, rooms, groups, scenarios } = householdCache;
    return { devices, rooms, groups, scenarios };
  }
  // A short-budget caller must not inherit a long single-flight wait.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([refreshHousehold(timeoutMs), new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('household refresh deadline')), Math.max(1, timeoutMs));
  })]); } finally { if (timer) clearTimeout(timer); }
}

function refreshHousehold(timeoutMs: number): Promise<Omit<Household, "at">> {
  if (householdRefresh) return householdRefresh;
  householdRefresh = loadHousehold(timeoutMs).finally(() => { householdRefresh = null; });
  return householdRefresh;
}

async function loadHousehold(timeoutMs: number): Promise<Omit<Household, "at">> {
  const res = await iotFetch("/v1.0/user/info", Math.min(timeoutMs, 4000));
  const info = (await res.json()) as {
    rooms?: YandexRoom[];
    devices?: YandexDevice[];
    groups?: YandexGroup[];
    scenarios?: YandexScenario[];
  };
  if (!Array.isArray(info.devices)) throw new Error('Invalid household response');
  const rooms = info.rooms ?? [];
  const roomName = new Map(rooms.map((r) => [r.id, r.name]));
  const fill = <T extends { room?: string }>(list: T[]): T[] =>
    list.map((x) => ({ ...x, roomName: x.room ? roomName.get(x.room) : undefined }));
  const devices = fill(info.devices ?? []);
  const groups = fill(info.groups ?? []);
  const scenarios = (info.scenarios ?? []).filter(s => typeof s.id === 'string' && typeof s.name === 'string');
  householdCache = { at: Date.now(), devices, rooms, groups, scenarios };
  if (snapshotPath) {
    try {
      fs.mkdirSync(path.dirname(snapshotPath), { recursive: true, mode: 0o700 });
      const temp = `${snapshotPath}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ owner: owner(), household: discoverySnapshot(householdCache) }), { mode: 0o600 });
      fs.chmodSync(temp, 0o600);
      fs.renameSync(temp, snapshotPath);
    } catch { /* disk failure must not discard good network data */ }
  }
  return { devices, rooms, groups, scenarios };
}

/** Official scenario launch: one bodyless POST, no retries; acceptance is not device state. */
export async function yandexScenarioAction(scenario: YandexScenario, timeoutMs: number): Promise<{ accepted: boolean; requestId?: string; details: unknown }> {
  const res = await iotFetch(`/v1.0/scenarios/${encodeURIComponent(scenario.id)}/actions`, timeoutMs, { method: 'POST' });
  const body = await res.json() as { status?: string; request_id?: string; message?: string };
  return { accepted: body.status === 'ok', requestId: body.request_id, details: body };
}

/** Read only the selected device for toggle, never use stale cached on/off state. */
export async function yandexDeviceState(device: YandexDevice, timeoutMs: number): Promise<YandexDevice> {
  const res = await iotFetch(`/v1.0/devices/${encodeURIComponent(device.id)}`, timeoutMs);
  const fresh = await res.json() as Partial<YandexDevice>;
  // Never fill a missing live state from stale household capabilities.
  return { id: device.id, name: device.name, type: device.type, ...fresh, capabilities: fresh.capabilities, roomName: device.roomName };
}

/** Список устройств из SWR-кэша. */
export async function yandexDevices(timeoutMs: number): Promise<YandexDevice[]> {
  return (await yandexHousehold(timeoutMs)).devices;
}

/** Нечёткий поиск устройства/группы по названию. */
export function matchYandexDevice(devices: { id: string; name: string }[], target: string): { id: string; name: string } | null {
  const q = target.trim().toLowerCase();
  if (!q) return null;
  const norm = (s: string) => s.toLowerCase().replace(/["«»]/g, "").trim();
  return (
    devices.find((d) => norm(d.name) === q) ??
    devices.find((d) => norm(d.name).includes(q) || q.includes(norm(d.name))) ??
    devices.find((d) => norm(d.name).split(/\s+/).some((w) => w.length >= 4 && q.includes(w))) ??
    null
  );
}

/** Текущее значение capability устройства (например on_off). */
function capabilityValue(device: YandexDevice, capType: string, instance: string): unknown {
  const cap = device.capabilities?.find((c) => c.type === capType);
  if (!cap) return undefined;
  if (cap.state?.instance === instance) return cap.state.value;
  if (cap.parameters?.instance === instance && cap.state) return cap.state.value;
  return cap.state?.value;
}

function hasCapability(device: YandexDevice, capType: string): boolean {
  return !!device.capabilities?.some((c) => c.type === capType);
}

export interface Hsv {
  h: number;
  s: number;
  v: number;
}

interface ActionResult { status?: string; error_code?: string; error_message?: string }
interface ActionTargetResult {
  id?: string;
  action_result?: ActionResult;
  capabilities?: { state?: { action_result?: ActionResult } }[];
}

function actionResultText(target: ActionTargetResult | undefined): string {
  const results = [...(target?.action_result ? [target.action_result] : []), ...(target?.capabilities ?? []).map(c => c.state?.action_result)];
  const failed = results.find(r => r?.status !== 'DONE' || !!r.error_code);
  if (results.length && results.every(r => r?.status === 'DONE' && !r.error_code)) return 'выполнено';
  if (!failed) return 'Яндекс не подтвердил выполнение действия';
  const reasons: Record<string, string> = {
    DEVICE_UNREACHABLE: 'устройство недоступно; выполнение не подтверждено',
    DEVICE_OFFLINE: 'устройство не в сети', DEVICE_BUSY: 'устройство занято',
    INVALID_ACTION: 'действие не поддерживается устройством', INVALID_VALUE: 'действие не поддерживается устройством',
    INTERNAL_ERROR: 'сбой или таймаут провайдера устройства', TIMEOUT: 'сбой или таймаут провайдера устройства',
  };
  const reason = (failed.error_code && reasons[failed.error_code]) || `Яндекс вернул статус ${failed.status ?? 'UNKNOWN'}`;
  return `${reason}${failed.error_code ? ` [${failed.error_code}]` : ''}${failed.error_message ? `: ${failed.error_message.slice(0, 300)}` : ''}`;
}

export function safeActionOutcome(result: string): string {
  if (result === 'выполнено') return result;
  if (/\[(INVALID_ACTION|INVALID_VALUE)\]/.test(result)) return 'Устройство не поддерживает это действие.';
  if (/\[DEVICE_BUSY\]/.test(result)) return 'Устройство занято; выполнение не подтверждено. Не повторяю команду.';
  if (/speaker|uniproxy|speechkit/i.test(result)) return 'Станция не подтвердила команду. Результат пока неизвестен. Не повторяю команду.';
  return 'Выполнение команды не подтверждено. Результат пока неизвестен. Не повторяю команду.';
}

/** Bounded read-only reconciliation; a current matching value is NOT command causality. */
export async function readbackAction(device: YandexDevice, action: string, result: string, startedAt: number): Promise<{ text: string; details: Record<string, unknown> }> {
  const unknown = safeActionOutcome(result);
  try {
    const fresh = await yandexDeviceState(device, 1800);
    const cap = fresh.capabilities?.find(c => c.type === 'devices.capabilities.on_off' && c.state?.instance === 'on');
    const on = cap?.state?.value;
    const expected = action === 'on' ? true : action === 'off' ? false : action === 'toggle' ? capabilityValue(device, 'devices.capabilities.on_off', 'on') !== true : undefined;
    const rawTs = cap?.state?.last_updated ?? cap?.state?.updated_at;
    const timestamp = typeof rawTs === 'number' ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : typeof rawTs === 'string' ? Date.parse(rawTs) : NaN;
    return { text: typeof on === 'boolean' ? `Сейчас ${on ? 'включено' : 'выключено'}, подтверждение команды не получено. Не повторяю команду.` : unknown,
      details: { result, on, expected, matches: expected !== undefined && on === expected, timestamp: Number.isFinite(timestamp) ? timestamp : null,
        stateUpdatedAfterCommand: Number.isFinite(timestamp) && timestamp >= startedAt && timestamp <= Date.now() } };
  } catch (e) { return { text: unknown, details: { result, readbackError: String(e) } }; }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** "#rrggbb" или "r,g,b" (0–255) → HSV для devices.capabilities.color. */
export function rgbToHsv(input: string): Hsv | null {
  let r: number, g: number, b: number;
  const hex = input.trim().match(/^#?([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    r = (n >> 16) & 0xff;
    g = (n >> 8) & 0xff;
    b = n & 0xff;
  } else {
    const parts = input.split(",").map((s) => Number(s.trim()));
    if (parts.length !== 3 || parts.some((p) => !Number.isFinite(p))) return null;
    [r, g, b] = parts;
  }
  r = clamp(r, 0, 255) / 255;
  g = clamp(g, 0, 255) / 255;
  b = clamp(b, 0, 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return { h: Math.round(h), s: Math.round((max ? d / max : 0) * 100), v: Math.round(max * 100) };
}

function actionsFor(target: { capabilities?: YandexCapability[] }, action: string, value: number | Hsv | null): unknown[] {
  if (action === "brightness") {
    return [{ type: "devices.capabilities.range", state: { instance: "brightness", value } }];
  }
  if (action === "color") {
    return [{ type: "devices.capabilities.color", state: { instance: "hsv", value } }];
  }
  // toggle: читаем текущее on_off и инвертируем (toggle в Platform API отсутствует)
  let on = action === "on";
  if (action === "toggle") {
    const cur = capabilityValue(target as YandexDevice, "devices.capabilities.on_off", "on");
    on = cur !== true; // известно включено → выключаем, иначе включаем
  }
  return [{ type: "devices.capabilities.on_off", state: { instance: "on", value: on } }];
}

/** Выполнить действие над устройством. action: on|off|toggle|brightness|color; value — 0–100 или HSV. */
export async function yandexDeviceAction(
  device: YandexDevice,
  action: string,
  value: number | Hsv | null,
  timeoutMs: number
): Promise<string> {
  const res = await iotFetch("/v1.0/devices/actions", timeoutMs, {
    method: "POST",
    body: JSON.stringify({ devices: [{ id: device.id, actions: actionsFor(device, action, value) }] }),
  });
  const body = (await res.json()) as { devices?: ActionTargetResult[] };
  const outcome = actionResultText(body.devices?.find(d => d.id === device.id) ?? body.devices?.[0]);
  const offline = device.state && /^(offline|unreachable)$/i.test(device.state);
  return outcome === 'выполнено' || !offline ? outcome : `${outcome}; состояние устройства: ${device.state}`;
}

/** Действие над группой устройств (/v1.0/groups/actions). */
export async function yandexGroupAction(
  group: YandexGroup,
  action: string,
  value: number | Hsv | null,
  timeoutMs: number
): Promise<string> {
  const res = await iotFetch("/v1.0/groups/actions", timeoutMs, {
    method: "POST",
    body: JSON.stringify({ groups: [{ id: group.id, actions: actionsFor(group, action, value) }] }),
  });
  const body = (await res.json()) as { groups?: ActionTargetResult[] };
  return actionResultText(body.groups?.find(g => g.id === group.id) ?? body.groups?.[0]);
}

export { capabilityValue, hasCapability };
