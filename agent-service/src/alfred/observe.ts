/**
 * Alfred state probe — read-only наблюдение за состоянием одного resolved
 * устройства через существующий точечный GET (yandexDeviceState).
 *
 * Рамки пилота:
 *  - opt-in: ALFRED_STATE_PROBE=1 и ровно один ALFRED_STATE_PROBE_DEVICE;
 *    без них probe полностью молчит (ни одного сетевого вызова);
 *  - только одиночные устройства: id вида group:* и любые id вне allowlist
 *    отбрасываются до сети; fan-out отсутствует по построению;
 *  - single-flight на id, глобальный min-interval между GET, bounded timeout;
 *  - свежий HTTP-ответ сам по себе НЕ доказательство актуального состояния:
 *    offline/unreachable, ошибка чтения, не-boolean value, битая/«будущая»
 *    метка last_updated → unknown (исход фиксируется, состоянию не верим);
 *  - храним раздельно at (момент завершения нашего чтения) и lastChangeAt
 *    (last_updated устройства, мс); TTL считается по at, lastChangeAt —
 *    диагностика расхождений;
 *  - audit краткий и обезличенный: хэш id вместо сырого, исход, boolean,
 *    метки времени; сырой текст команд и сырой deviceId не пишутся;
 *  - мутаций нет: единственная сетевая операция — GET /v1.0/devices/{id}
 *    через yandexDeviceState (тот же примитив, что toggle/readback).
 *
 * В решения policy кэш probe на этом шаге НЕ подключён (no-op поведение
 * не меняется): это наблюдение качества данных перед следующим шагом.
 */
import { createHash } from 'node:crypto';
import { audit } from '../db.js';
import { config } from '../config.js';
import { background } from '../background.js';
import { yandexDeviceState, type YandexDevice } from '../mcp/yandex-iot.js';
import type { DeviceState } from './types.js';

export type ProbeOutcome = 'ok' | 'offline' | 'no_capability' | 'dubious' | 'error';

export interface ProbeRecord {
  outcome: ProbeOutcome;
  on: boolean | null;
  /** Момент завершения нашего чтения (response time). */
  at: number;
  /** last_updated/updated_at устройства в мс; null — провайдер не прислал. */
  lastChangeAt: number | null;
  rttMs: number;
}

export interface StateProbeConfig {
  enabled: boolean;
  /** Единственный allowlisted deviceId; пусто — probe выключен. */
  deviceId: string;
  timeoutMs: number;
  ttlMs: number;
  negTtlMs: number;
  minIntervalMs: number;
}

export interface StateProbeDeps {
  fetchDevice?: (deviceId: string, timeoutMs: number) => Promise<Partial<YandexDevice>>;
  now?: () => number;
  auditFn?: (event: string, meta: Record<string, unknown>) => void;
  cfg?: Partial<StateProbeConfig>;
}

/** Допуск часов для last_updated из будущего, дальше — метаданным не верим. */
const FUTURE_SKEW_MS = 60_000;

/**
 * Разбор свежего GET одного устройства: в сомнении — unknown, доверия по
 * одному HTTP-ответу нет. Общие правила probe и live-readback: offline/
 * unreachable, не-boolean value, битая/«будущая» метка — состоянию не верим.
 */
export function interpretDeviceState(fresh: Partial<YandexDevice>, t0: number, t1: number): ProbeRecord {
  const base = { at: t1, rttMs: t1 - t0, lastChangeAt: null as number | null, on: null as boolean | null };
  // Устройство offline/unreachable — свежий HTTP-ответ ничего не доказывает.
  if (typeof fresh.state === 'string' && /offline|unreachable/i.test(fresh.state)) {
    return { ...base, outcome: 'offline' };
  }
  const cap = fresh.capabilities?.find(
    (c) => c.type === 'devices.capabilities.on_off' && c.state?.instance === 'on',
  );
  if (!cap) return { ...base, outcome: 'no_capability' };
  const value = cap.state?.value;
  if (typeof value !== 'boolean') return { ...base, outcome: 'dubious' };
  const rawTs = cap.state?.last_updated ?? cap.state?.updated_at;
  let lastChangeAt: number | null = null;
  if (rawTs !== undefined && rawTs !== null) {
    const ts =
      typeof rawTs === 'number' ? (rawTs < 1e12 ? rawTs * 1000 : rawTs)
      : typeof rawTs === 'string' ? Date.parse(rawTs)
      : NaN;
    // Мусорная или «будущая» метка — метаданным не верим, состоянию тоже.
    if (!Number.isFinite(ts) || ts > t1 + FUTURE_SKEW_MS) return { ...base, outcome: 'dubious' };
    lastChangeAt = ts;
  }
  return { outcome: 'ok', on: value, at: t1, lastChangeAt, rttMs: t1 - t0 };
}

function configFromEnv(): StateProbeConfig {
  return {
    enabled: config.alfredStateProbe,
    deviceId: config.alfredStateProbeDevice,
    timeoutMs: config.alfredStateProbeTimeoutMs,
    ttlMs: config.alfredStateProbeTtlMs,
    negTtlMs: config.alfredStateProbeNegTtlMs,
    minIntervalMs: config.alfredStateProbeMinIntervalMs,
  };
}

/** Прод-читалка: существующий точечный GET одного устройства, без обхода дома. */
const defaultFetchDevice = (deviceId: string, timeoutMs: number): Promise<Partial<YandexDevice>> =>
  yandexDeviceState({ id: deviceId, name: '', type: '' } as YandexDevice, timeoutMs);

export class AlfredStateProbe {
  private readonly records = new Map<string, ProbeRecord>();
  private readonly inflight = new Map<string, Promise<void>>();
  private lastFetchAt = -Infinity;

  constructor(private readonly deps: StateProbeDeps = {}) {}

  private cfg(): StateProbeConfig {
    return { ...configFromEnv(), ...this.deps.cfg };
  }

  private now(): number {
    return (this.deps.now ?? (() => Date.now()))();
  }

  private fetchDevice(): (deviceId: string, timeoutMs: number) => Promise<Partial<YandexDevice>> {
    return this.deps.fetchDevice ?? defaultFetchDevice;
  }

  /**
   * Синхронное чтение (StateProvider-совместимо, для следующего шага):
   * только доверенное (outcome ok) и свежее по TTL наблюдение, иначе null.
   */
  get(deviceId: string): DeviceState | null {
    const cfg = this.cfg();
    if (!cfg.enabled || !cfg.deviceId || deviceId !== cfg.deviceId) return null;
    const rec = this.records.get(deviceId);
    if (!rec || rec.outcome !== 'ok' || typeof rec.on !== 'boolean') return null;
    if (this.now() - rec.at > cfg.ttlMs) return null;
    return { on: rec.on, at: rec.at };
  }

  /** Полная запись наблюдения (диагностика/тесты), без TTL-отсечки. */
  peek(deviceId: string): ProbeRecord | null {
    return this.records.get(deviceId) ?? null;
  }

  /**
   * Триггер наблюдения после решения fast path. Fire-and-forget: ничего не
   * ждёт, не бросает, не блокирует голос; дубликаты схлопываются single-flight,
   * свежий кэш и недавняя неудача не перечитываются, обхода дома нет.
   */
  observe(deviceId: string | null | undefined): void {
    try {
      const cfg = this.cfg();
      if (!cfg.enabled || !cfg.deviceId) return;
      if (!deviceId || deviceId.startsWith('group:')) return; // группы не читаем
      if (deviceId !== cfg.deviceId) return; // allowlist: ровно одно устройство
      const now = this.now();
      const rec = this.records.get(deviceId);
      if (rec) {
        if (rec.outcome === 'ok' && now - rec.at <= cfg.ttlMs) return; // ещё свежо
        if (rec.outcome !== 'ok' && now - rec.at <= cfg.negTtlMs) return; // недавняя неудача
      }
      if (now - this.lastFetchAt < cfg.minIntervalMs) return; // глобальный throttle
      if (this.inflight.has(deviceId)) return; // single-flight
      const task = this.run(deviceId).finally(() => this.inflight.delete(deviceId));
      this.inflight.set(deviceId, task);
      background(task);
    } catch {
      /* наблюдение никогда не ломает голосовой путь */
    }
  }

  private async run(deviceId: string): Promise<void> {
    const t0 = this.now();
    this.lastFetchAt = t0;
    let rec: ProbeRecord;
    try {
      const fresh = await this.fetchDevice()(deviceId, Math.max(1, this.cfg().timeoutMs));
      rec = this.interpret(fresh, t0, this.now());
    } catch {
      const t1 = this.now();
      rec = { outcome: 'error', on: null, at: t1, lastChangeAt: null, rttMs: t1 - t0 };
    }
    this.records.set(deviceId, rec);
    this.writeAudit(deviceId, rec);
  }

  /** Разбор свежего GET: в сомнении — unknown, доверия по одному HTTP нет. */
  private interpret(fresh: Partial<YandexDevice>, t0: number, t1: number): ProbeRecord {
    return interpretDeviceState(fresh, t0, t1);
  }

  /** Краткий обезличенный audit: хэш id вместо сырого, без текста команд. */
  private writeAudit(deviceId: string, rec: ProbeRecord): void {
    try {
      const fn = this.deps.auditFn ?? ((event: string, meta: Record<string, unknown>) => audit(event, meta));
      fn('alfred.state_probe', {
        dev: createHash('sha256').update(deviceId).digest('hex').slice(0, 12),
        outcome: rec.outcome,
        on: rec.on,
        lastChangeAt: rec.lastChangeAt,
        rttMs: Math.round(rec.rttMs),
      });
    } catch {
      /* audit не должен ломать probe */
    }
  }
}

let shared: AlfredStateProbe | null = null;

/** Ленивый синглтон для service.ts (прод-конфиг из env). */
export function getStateProbe(): AlfredStateProbe {
  if (!shared) shared = new AlfredStateProbe();
  return shared;
}

/** Тестовый хук: подменить probe (null — сброс к ленивому прод-конфигу). */
export function _setStateProbeForTests(p: AlfredStateProbe | null): void {
  shared = p;
}
