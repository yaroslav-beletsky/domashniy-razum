/**
 * Каталог устройств для Alfred policy.
 *
 * Прод: строится из кэша household Яндекса (read-only, уже лежит в памяти
 * agent-service; новых обращений к облаку НЕ делает). Состояние устройств
 * кэш не хранит принципиально (см. yandex-iot.ts), поэтому state-провайдер
 * прода возвращает «неизвестно» → no-op в проде никогда не срабатывает.
 *
 * Тесты: синтетический каталог (tests/alfred-*.test.mjs).
 */
import fs from 'node:fs';
import { yandexHousehold, yandexHouseholdAge, type YandexDevice, type YandexGroup } from '../mcp/yandex-iot.js';
import type { Catalog, CatalogDevice, ConfirmedBinding, DeviceState, StateProvider } from './types.js';

function aliasesFor(d: YandexDevice | YandexGroup): string[] {
  const base = d.name.toLowerCase().trim();
  const aliases = new Set<string>([base]);
  // «Свет кухня» → отдельные слова как слабые алиасы не берём; только полные
  // имена и явные aliases группы. Синонимы («лампочка») покрывает policy.
  for (const a of ('aliases' in d ? (d.aliases ?? []) : [])) aliases.add(String(a).toLowerCase());
  return [...aliases];
}

/** Из кэша household в Catalog. Ничего не запрашивает у облака. */
export async function catalogFromYandex(timeoutMs = 1000): Promise<Catalog | null> {
  try {
    if (yandexHouseholdAge() === Infinity) return null;
    const h = await yandexHousehold(timeoutMs);
    const devices: CatalogDevice[] = [
      ...h.devices.map((d) => ({
        id: d.id,
        name: d.name,
        aliases: aliasesFor(d),
        room: d.roomName ?? null,
        canPower: (d.capabilities ?? []).some((c) => c.type === 'devices.capabilities.on_off'),
      })),
      ...h.groups.map((g) => ({
        id: `group:${g.id}`,
        name: g.name,
        aliases: aliasesFor(g),
        room: g.roomName ?? null,
        canPower: (g.capabilities ?? []).some((c) => c.type === 'devices.capabilities.on_off'),
      })),
    ];
    return { rooms: [...new Set(h.rooms.map((r) => r.name))], devices };
  } catch {
    return null;
  }
}

/** Прод state-провайдер: состояние не подтверждено (кэш его не хранит). */
export const unknownState = () => null;

/**
 * Подтверждённые владельцем привязки (Alfred confirmed bindings).
 *
 * Opt-in: только если задан ALFRED_CONFIRMED_BINDINGS_FILE. Файл живёт вне
 * git (на стенде — в secrets/agent, куда mcp.env уже не коммитится); в репо
 * нет ни правил, ни deviceId. Нет файла/переменной — правил нет, resolver
 * работает как раньше. Формат JSON-массива:
 *   [{ "type": "light", "room": "кухня", "deviceId": "<id из каталога>" }]
 * Валидация строгая: иное поле type, пустые room/deviceId — ошибка конфига.
 * Memo по содержимому: одинаковый mtime в Linux не скрывает правки.
 */
let bindingsMemo: { file: string; source: string; rules: ConfirmedBinding[] } | null = null;

export function loadConfirmedBindings(
  file = process.env.ALFRED_CONFIRMED_BINDINGS_FILE ?? '',
): ConfirmedBinding[] {
  if (!file) return [];
  let source: string;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (err) {
    bindingsMemo = null;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  if (bindingsMemo?.file === file && bindingsMemo.source === source) return bindingsMemo.rules;
  const raw: unknown = JSON.parse(source);
  if (!Array.isArray(raw)) throw new Error('confirmed bindings: expected JSON array');
  const rules: ConfirmedBinding[] = raw.map((r, i) => {
    const o = r as Partial<ConfirmedBinding>;
    if (o?.type !== 'light') throw new Error(`confirmed bindings[${i}]: type must be "light"`);
    const phrase = typeof o.phrase === 'string' ? o.phrase.trim() : '';
    if (o.phrase !== undefined && !phrase) {
      throw new Error(`confirmed bindings[${i}]: phrase must be non-empty string`);
    }
    if ((typeof o.room !== 'string' || !o.room.trim()) && !phrase) {
      throw new Error(`confirmed bindings[${i}]: room must be non-empty string`);
    }
    if (typeof o.deviceId !== 'string' || !o.deviceId.trim()) {
      throw new Error(`confirmed bindings[${i}]: deviceId must be non-empty string`);
    }
    return {
      type: 'light',
      room: typeof o.room === 'string' ? o.room : '',
      deviceId: o.deviceId,
      ...(phrase ? { phrase } : {}),
    };
  });
  bindingsMemo = { file, source, rules };
  return rules;
}

/**
 * Локальная тестовая фикстура. Только если задан ALFRED_FIXTURE_FILE.
 * Не ходит в облако и не подменяет прод: без переменной catalogFromYandex
 * работает как раньше. Формат:
 * { "catalog": Catalog, "state"?: { "<deviceId>": { "on": boolean } } }
 * at состояния — момент чтения файла, чтобы TTL no-op был свежим и явным.
 */
export function loadAlfredFixture(file = process.env.ALFRED_FIXTURE_FILE): { catalog: Catalog; state: StateProvider } | null {
  if (!file) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { catalog?: Catalog; state?: Record<string, { on?: boolean }> };
  const catalog = raw.catalog;
  if (!catalog || !Array.isArray(catalog.rooms) || !Array.isArray(catalog.devices)) {
    throw new Error('ALFRED_FIXTURE_FILE: expected { catalog: { rooms, devices } }');
  }
  const at = Date.now();
  const states = new Map<string, DeviceState>();
  for (const [id, st] of Object.entries(raw.state ?? {})) {
    if (st && typeof st.on === 'boolean') states.set(id, { on: st.on, at });
  }
  const state: StateProvider = (id) => states.get(id) ?? null;
  return { catalog, state };
}
// СВЕРКА 06.12.2026: сверен полностью — 11 расхождений с dist-old/alfred_catalog.js только типы; memo по source (ENOENT→[]), строгий разбор JSON-массива и aliasesFor совпадают. Journal: write + патч memo.
