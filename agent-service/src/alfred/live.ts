/** Alfred live: station gate, last-target context and read-only state cache.
 * Writes require an explicit HA mapping and go through the HA provider only.
 */
import { createHash } from 'node:crypto';
import { getHaHomeProvider } from '../home/ha.js';
import { haEnabled, homeMapping } from '../home/mapping.js';
import { operationId } from '../home/ops.js';
import type { HomeProvider } from '../home/types.js';
import { audit, type StationRow } from '../db.js';
import { config } from '../config.js';
import { getStationConfig } from '../station-config.js';
import { stationByDevice } from '../station-lookup.js';
import { yandexDeviceState, type YandexDevice } from '../mcp/yandex-iot.js';
import { homeVoice } from '../home/dispatch.js';
import { interpretDeviceState } from './observe.js';
import type { DeviceState } from './types.js';

/**
 * Фиксированные голосовые строки live-режима (короткие, без markdown/эмодзи).
 * Исход → строка:
 *  - executed     → turnedOn «Включаю» / turnedOff «Выключила» (состояние
 *                   подтверждено readback'ом, обычно с 1–2 попытки);
 *  - no_op        → alreadyOn «Уже горит» / alreadyOff «Уже выключена»
 *                   (POST не отправлялся, свежее состояние уже совпадало);
 *  - unconfirmed  → unconfirmedOn «Не уверена, что включилась» / unconfirmedOff —
 *                   команда принята (или исход POST неизвестен), но за бюджет
 *                   readback подтверждения нет; повторный POST не шлём;
 *  - unavailable  → unavailable «Лампа не отвечает» — устройство явно
 *                   offline/unreachable (readback или провайдер);
 *  - clarify      → «В какой комнате?»; noTarget → «Такой лампы нет»;
 *  - negation     → negatedOn «Не включаю» / negatedOff «Не выключаю» —
 *                   отрицание без мутации: фиксированный ответ вместо ухода
 *                   в раннер (там NO_CONTROL звучал бы как сбой).
 */
export const LIVE_TEXT = {
  turnedOn: 'Включаю',
  turnedOff: 'Выключила',
  alreadyOn: 'Уже горит',
  alreadyOff: 'Уже выключена',
  unconfirmedOn: 'Не уверена, что включилась',
  unconfirmedOff: 'Не уверена, что выключилась',
  unavailable: 'Лампа не отвечает',
  clarify: 'В какой комнате?',
  noTarget: 'Такой лампы нет',
  negatedOn: 'Не включаю',
  negatedOff: 'Не выключаю',
} as const;

export type LiveOutcome = 'executed' | 'unconfirmed' | 'unavailable' | 'no_op' | 'rejected';

export interface LiveResult {
  outcome: LiveOutcome;
  text: string;
  reason?: string;
  deviceId: string;
  action: 'turn_on' | 'turn_off';
  ms: number;
  via?: 'ha';
}

/** Read-only legacy state probe. */
export interface LiveReadbackResult {
  on: boolean | null;
  offline: boolean;
  at: number;
  /** last_updated/updated_at устройства (мс); null — провайдер не прислал. */
  lastChangeAt?: number | null;
}

export interface LiveExecutorConfig {
  stations: string[];
  devices: string[];
  readbackTimeoutMs: number;
  readbackBudgetMs: number;
  stateTtlMs: number;
  /** TTL последней цели станции для «выключи»/«включи» без объекта. */
  lastTargetTtlMs: number;
}

/**
 * Последняя разрешённая цель станции (только live allowlist): «выключи» или
 * «включи» без объекта применяются к ней, но только при свежем
 * подтверждённом состоянии (проверяет service через get).
 */
export interface LiveLastTarget {
  deviceId: string;
  action: 'turn_on' | 'turn_off';
  at: number;
  /**
   * Голосовая метка цели («мох», «торшер в комнате «Кабинет»», «свет в
   * комнате «Кабинет»»): озвучка ответа пути памяти и контекст следующего
   * голого глагола. Строится из фразы команды (service.spokenTargetLabel)
   * коротко — без комнаты; комната добавляется только при неоднозначности
   * предмета (тот же есть в других комнатах). Живёт вместе с целью
   * в пределах того же TTL.
   */
  label?: string;
}

export interface LiveExecutorDeps {
  readback?: (deviceId: string, timeoutMs: number) => Promise<LiveReadbackResult>;
  home?: HomeProvider;
  now?: () => number;
  auditFn?: (event: string, meta: Record<string, unknown>) => void;
  cfg?: Partial<LiveExecutorConfig>;
  /** Подмена поиска станции (тесты); прод читает SQLite. */
  stationLookup?: (device: string) => StationRow | undefined;
}

function defaultStationLookup(device: string): StationRow | undefined {
  return stationByDevice(device);
}

function configFromEnv(): LiveExecutorConfig {
  return {
    stations: config.alfredLiveStations,
    devices: config.alfredLiveDevices,
    readbackTimeoutMs: config.alfredLiveReadbackTimeoutMs,
    readbackBudgetMs: config.alfredLiveReadbackBudgetMs,
    stateTtlMs: config.alfredStateTtlMs,
    lastTargetTtlMs: config.alfredLiveLastTargetTtlMs,
  };
}

/** Прод-readback: точечный GET + те же строгие правила, что у state probe. */
const defaultReadback = async (deviceId: string, timeoutMs: number): Promise<LiveReadbackResult> => {
  const t0 = Date.now();
  const fresh = await yandexDeviceState({ id: deviceId, name: '', type: '' } as YandexDevice, timeoutMs);
  const rec = interpretDeviceState(fresh, t0, Date.now());
  return {
    on: rec.outcome === 'ok' ? rec.on : null,
    offline: rec.outcome === 'offline',
    at: rec.at,
    lastChangeAt: rec.lastChangeAt,
  };
};

/** Жёсткий дедлайн поверх deps: даже проигнорированный AbortSignal не повесит голос. */
async function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('live deadline')), Math.max(1, ms));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const noopText = (action: 'turn_on' | 'turn_off') => (action === 'turn_on' ? LIVE_TEXT.alreadyOn : LIVE_TEXT.alreadyOff);

export function liveNoopText(action: 'turn_on' | 'turn_off'): string {
  return noopText(action);
}

/** Фиксированный ответ на отрицание без мутации — для service live-ветки. */
export function liveNegatedText(action: 'turn_on' | 'turn_off'): string {
  return action === 'turn_on' ? LIVE_TEXT.negatedOn : LIVE_TEXT.negatedOff;
}

export class AlfredLiveExecutor {
  /** Только подтверждённые readback'ом состояния (at — момент чтения). */
  private readonly confirmed = new Map<string, DeviceState>();
  /** stationDevice → последняя разрешённая цель (контекст для «выключи» без объекта). */
  private readonly lastTargets = new Map<string, LiveLastTarget>();

  constructor(private readonly deps: LiveExecutorDeps = {}) {}

  private cfg(): LiveExecutorConfig {
    return { ...configFromEnv(), ...this.deps.cfg };
  }

  private now(): number {
    return (this.deps.now ?? (() => Date.now()))();
  }

  /**
   * Live для станции: режим live И отдельный гейт live-исполнения в снимке
   * настроек. Вне этого live не существует — станция работает как dry_run.
   * Снимок передаёт ход (неизменяемая ревизия); без него читается текущий.
   * deps.cfg.stations — только тестовая подмена, прод его не задаёт.
   */
  stationAllowed(stationDevice: string, snap?: { alfredMode: string; liveEnabled: boolean } | null): boolean {
    if (this.deps.cfg?.stations) return this.cfg().stations.includes(stationDevice);
    const s = snap ?? this.snapOf(stationDevice);
    return !!s && s.alfredMode === 'live' && s.liveEnabled;
  }

  /** Allowlist устройства: ровно подтверждённые deviceId этой станции, группы отсекаются. */
  deviceAllowed(deviceId: string, stationDevice?: string): boolean {
    if (!deviceId || deviceId.startsWith('group:')) return false;
    if (haEnabled() && homeMapping(deviceId)?.active_provider === 'ha') return true;
    if (this.deps.cfg?.devices) return this.cfg().devices.includes(deviceId);
    if (!stationDevice) return false;
    const s = this.snapOf(stationDevice);
    return !!s && s.liveDevices.includes(deviceId);
  }

  private snapOf(stationDevice: string): { alfredMode: string; liveEnabled: boolean; liveDevices: string[] } | null {
    const row = (this.deps.stationLookup ?? defaultStationLookup)(stationDevice);
    return row ? getStationConfig(row) : null;
  }

  /**
   * Запомнить последнюю цель станции. Только allowlist (станция+устройство) —
   * вне live-рамок контекст не хранится и не применяется.
   */
  setLastTarget(stationDevice: string, deviceId: string, action: 'turn_on' | 'turn_off', label?: string): void {
    if (!this.stationAllowed(stationDevice) || !this.deviceAllowed(deviceId, stationDevice)) return;
    this.lastTargets.set(stationDevice, { deviceId, action, at: this.now(), label });
  }

  /** Свежая последняя цель станции или null (просроченная удаляется). */
  getLastTarget(stationDevice: string): LiveLastTarget | null {
    const t = this.lastTargets.get(stationDevice);
    if (!t) return null;
    if (this.now() - t.at > this.cfg().lastTargetTtlMs) {
      this.lastTargets.delete(stationDevice);
      return null;
    }
    return t;
  }

  /** Сброс контекста: смена комнаты, неоднозначность, протухшее состояние. */
  clearLastTarget(stationDevice: string): void {
    this.lastTargets.delete(stationDevice);
  }

  /**
   * Подтверждённое свежее состояние (StateProvider-совместимо): только
   * readback-подтверждённое и в пределах TTL, иначе null (unknown — не выдумываем).
   */
  get(deviceId: string): DeviceState | null {
    const st = this.confirmed.get(deviceId);
    if (!st) return null;
    if (this.now() - st.at > this.cfg().stateTtlMs) return null;
    return st;
  }

  /** Единственный путь записи, в том числе при прямом вызове без станции. */
  async execute(input: { deviceId: string; action: 'turn_on' | 'turn_off'; operation_id?: string; stationId?: number }): Promise<LiveResult> {
    const t0 = this.now();
    const { deviceId, action, stationId } = input;
    const id = input.operation_id ?? operationId();
    const mapping = homeMapping(deviceId);
    const denial = deviceId.startsWith('group:') ? 'unsupported_action'
      : !mapping || mapping.active_provider !== 'ha' ? 'not_found'
      : !haEnabled() ? 'ha_unavailable' : undefined;
    if (denial || !mapping) {
      const reason = denial ?? 'not_found';
      const outcome = reason === 'ha_unavailable' ? 'unavailable' : 'rejected';
      const answer: LiveResult = { outcome, reason, text: homeVoice(reason, outcome, action), deviceId, action, ms: this.now() - t0 };
      this.writeAudit(answer, id, stationId);
      return answer;
    }
    const r = await (this.deps.home ?? getHaHomeProvider()).call(mapping.entity_id, action, undefined, id, stationId);
    if (r.outcome === 'executed' || r.outcome === 'no_change') this.confirmed.set(deviceId, { on: action === 'turn_on', at: this.now() });
    else this.confirmed.delete(deviceId);
    const voiceOutcome = r.outcome === 'executed' ? 'confirmed' : r.reason === 'entity_unavailable' ? 'entity_unavailable' : r.outcome === 'unavailable' ? 'not_sent' : r.outcome;
    const text = r.outcome === 'no_change' ? noopText(action)
      : r.outcome === 'executed' ? (action === 'turn_on' ? LIVE_TEXT.turnedOn : LIVE_TEXT.turnedOff)
      : homeVoice(r.reason, voiceOutcome, action);
    const answer: LiveResult = { outcome: r.outcome === 'no_change' ? 'no_op' : r.outcome, reason: r.reason,
      text, deviceId, action, ms: this.now() - t0, via: 'ha' };
    this.writeAudit(answer, id, stationId);
    return answer;
  }

  /** Read-only fallback for legacy status. Never sends a command. */
  async probe(deviceId: string): Promise<DeviceState | null> {
    const mapping = haEnabled() ? homeMapping(deviceId) : undefined;
    if (mapping?.active_provider === 'ha') {
      const state = await (this.deps.home ?? getHaHomeProvider()).readState(mapping.entity_id);
      if (!state || !['on', 'off'].includes(state.state)) return null;
      const st = { on: state.state === 'on', at: this.now() };
      this.confirmed.set(deviceId, st);
      return st;
    }
    const cfg = this.cfg();
    const perAttempt = Math.max(1, Math.min(cfg.readbackTimeoutMs, cfg.readbackBudgetMs));
    try {
      const r = await bounded(
        (this.deps.readback ?? defaultReadback)(deviceId, perAttempt),
        perAttempt + 150,
      );
      if (r.offline || r.on === null) return null;
      const st: DeviceState = { on: r.on, at: this.now() };
      this.confirmed.set(deviceId, st);
      return st;
    } catch {
      return null;
    }
  }

  /** Краткий audit: исход, действие, длительность. Сырой deviceId и текст команды не пишем. */
  private writeAudit(r: LiveResult, id: string, stationId?: number): void {
    try {
      const fn = this.deps.auditFn ?? ((event: string, meta: Record<string, unknown>) => audit(event, meta, stationId));
      const dev = createHash('sha256').update(r.deviceId).digest('hex').slice(0, 12);
      fn('alfred.live', {
        dev,
        operation_id: id,
        reason_code: r.reason,
        action: r.action,
        outcome: r.outcome,
        via: r.via,
        ms: Math.round(r.ms),
      });
    } catch {
      /* audit не должен ломать голосовой путь */
    }
  }
}

let shared: AlfredLiveExecutor | null = null;

/** Ленивый синглтон для service.ts (прод-конфиг из env). */
export function getLiveExecutor(): AlfredLiveExecutor {
  if (!shared) shared = new AlfredLiveExecutor();
  return shared;
}

/** Тестовый хук: подменить executor (null — сброс к ленивому прод-конфигу). */
export function _setLiveExecutorForTests(e: AlfredLiveExecutor | null): void {
  shared = e;
}
