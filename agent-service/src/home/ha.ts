import fs from 'node:fs';
import WebSocketClient from 'ws';
import { config } from '../config.js';
import { audit, db } from '../db.js';
import { guardHome, safetyDenied } from './guard.js';
import { HomeOperations } from './ops.js';
import type { HomeProvider, HomeResult, HomeState } from './types.js';
import { HA_READ_COMMANDS, HaCatalogSync, verifiedCatalog, type CatalogSocket } from './catalog-sync.js';
export { HA_READ_COMMANDS } from './catalog-sync.js';

export interface HomeSocket {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}
export interface HaOptions {
  url: string; tokenFile: string; budgetMs: number;
  socket?: (url: string) => CatalogSocket;
  fetch?: typeof fetch;
  log?: (entry: object) => void;
  reconnectMs?: number;
  opsDir?: string;
  stationMode?: (stationId: number) => unknown;
  auditStationDenial?: (stationId: number | undefined, result: HomeResult) => void;
  auditStage?: (stationId: number | undefined, meta: Record<string, unknown>) => void;
}
/** Путь, который home.query имеет право читать по REST (restGet): только состояния.
 *  Комнат и устройств в REST API HA нет (404) — они читаются по сокету, HA_READ_COMMANDS. */
const HA_READ_PATHS: ReadonlySet<string> = new Set(['/api/states']);
export interface HaArea { area_id: string; name: string; aliases?: string[] }
/** Устройство из реестра: список сущностей HA здесь не отдаёт — он в реестре сущностей (HaEntity). */
export interface HaDevice { id: string; name?: string | null; name_by_user?: string | null; model?: string | null; manufacturer?: string | null; device_class?: string | null; area_id?: string | null; disabled_by?: unknown }
/** Сущность из реестра: связь с устройством и комнатой. area_id сущности важнее area_id устройства. */
export interface HaEntity { entity_id: string; id?: string; device_id?: string | null; area_id?: string | null; disabled_by?: unknown; entity_category?: string | null; name?: string | null; original_name?: string | null; aliases?: (string | null)[]; device_class?: string | null; original_device_class?: string | null }
export interface HaCatalog { areas: HaArea[]; devices: HaDevice[]; entities: HaEntity[] }
/** One persistent authenticated socket. Reads may retry; mutations NEVER replay. */
export class HaHomeProvider implements HomeProvider {
  readonly operations: HomeOperations;
  private readonly catalogSync: HaCatalogSync;
  private socket?: HomeSocket;
  private connecting?: Promise<void>;
  private ready = false;
  private closed = false;
  private seq = 0;
  private backoff = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private pending = new Map<number, { resolve: (v: any) => void; reject: () => void }>();
  private listeners = new Set<(state: HomeState) => void>();
  private uncertain = new Map<string, { service: string; until: number }>();
  constructor(private readonly options: HaOptions) {
    this.operations = new HomeOperations({ dir: options.opsDir, log: options.log });
    this.catalogSync = new HaCatalogSync({ socket: () => {
      const url = this.endpoint('/api/websocket').replace(/^http/, 'ws');
      if (options.socket) return options.socket(url);
      const ws = new WebSocketClient(url);
      return Object.assign(ws, { heartbeat: {
        ping: (nonce: Buffer) => ws.ping(nonce),
        onPong: (listener: (nonce: Buffer) => void) => { ws.on('pong', listener); },
        terminate: () => ws.terminate(),
      } });
    },
      token: () => this.token(), budgetMs: options.budgetMs, reconnectMs: options.reconnectMs });
  }
  startCatalog() { this.catalogSync.start(); }
  catalogLease(budgetMs = this.options.budgetMs, signal?: AbortSignal) { return this.catalogSync.acquire(budgetMs, signal); }
  capabilities() { return { provider: 'ha' as const, entities: [], services: ['turn_on', 'turn_off', 'brightness', 'color'] }; }
  private token(): string {
    const token = fs.readFileSync(this.options.tokenFile, 'utf8').trim();
    if (!token) throw new Error('ha_token_missing');
    return token;
  }
  private endpoint(path: string): string {
    const u = new URL(this.options.url);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error('ha_url_invalid');
    u.pathname = path;
    return u.toString();
  }
  private request(message: Record<string, unknown>, onSent?: () => void): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('ha_deadline')); }, this.options.budgetMs);
      this.pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: () => { clearTimeout(timer); reject(new Error('ha_disconnected')); } });
      try { this.socket!.send(JSON.stringify({ ...message, id })); onSent?.(); }
      catch { this.pending.get(id)?.reject(); this.pending.delete(id); }
    });
  }
  private connect(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('ha_closed'));
    if (this.ready) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<void>((resolve, reject) => {
      let settled = false;
      let ws: HomeSocket;
      const timer = setTimeout(() => { fail(); ws?.close(); }, this.options.budgetMs);
      const fail = () => { clearTimeout(timer); if (!settled) { settled = true; reject(new Error('ha_connect_failed')); } };
      try {
        const token = this.token();
        ws = (this.options.socket ?? (url => new WebSocket(url)))(this.endpoint('/api/websocket').replace(/^http/, 'ws'));
        this.socket = ws;
        ws.addEventListener('message', event => {
          if (ws !== this.socket) return;
          let m: any;
          try { m = JSON.parse(String(event.data)); } catch { return; }
          if (m.type === 'auth_required') { ws.send(JSON.stringify({ type: 'auth', access_token: token })); return; }
          if (m.type === 'auth_invalid') { fail(); ws.close(); return; }
          if (m.type === 'auth_ok') {
            // HA subscribe_events has no server entity filter: exact allowlist filtering below.
            void this.request({ type: 'subscribe_events', event_type: 'state_changed' }).then(() => {
              if (settled || ws !== this.socket) return;
              this.ready = true; this.backoff = 0; settled = true; clearTimeout(timer); resolve();
            }, () => { fail(); ws.close(); });
            return;
          }
          if (m.type === 'result') {
            const p = this.pending.get(m.id); this.pending.delete(m.id);
            if (m.success) p?.resolve(m.result); else p?.reject();
          }
          if (m.type === 'event' && m.event?.event_type === 'state_changed') {
            const d = m.event.data;
            if (typeof d?.entity_id === 'string' && d.new_state?.entity_id === d.entity_id) {
              for (const listener of this.listeners) listener(d.new_state);
            }
          }
        });
        const disconnected = () => {
          if (ws !== this.socket) return;
          this.ready = false; this.socket = undefined; fail();
          for (const p of this.pending.values()) p.reject();
          this.pending.clear();
          this.scheduleReconnect();
        };
        ws.addEventListener('close', disconnected);
        ws.addEventListener('error', () => { disconnected(); ws.close(); });
      } catch { fail(); }
    }).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }
  private scheduleReconnect(): void {
    if (this.closed || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.connect().catch(() => this.scheduleReconnect());
    }, Math.min(30000, (this.options.reconnectMs ?? 500) * 2 ** Math.min(this.backoff++, 6)));
    this.retry.unref();
  }
  async readState(entityId: string): Promise<HomeState | null> {
    if (!/^[a-z_]+\.[a-z0-9_]+$/.test(entityId) || safetyDenied(entityId, undefined, undefined, undefined, 'read')) return null;
    try {
      const deadline = Date.now() + this.options.budgetMs;
      const lease = await this.catalogLease();
      const { entity, device } = homeMetadata(lease.catalog, entityId);
      if (!lease.current() || !entity || entity.disabled_by || device?.disabled_by || (entity.device_id && !device) || safetyDenied(entityId, entity, device, undefined, 'read')) return null;
      const left = deadline - Date.now();
      if (left <= 0) return null;
      const path = `/api/states/${encodeURIComponent(entityId)}`;
      const r = await (this.options.fetch ?? fetch)(this.endpoint(path), { method: 'GET', headers: { Authorization: `Bearer ${this.token()}` }, signal: AbortSignal.timeout(left) });
      if (!r.ok) return null;
      const state = await r.json() as HomeState;
      return Date.now() < deadline && lease.current() && state?.entity_id === entityId && typeof state.state === 'string' && !safetyDenied(entityId, entity, device, state, 'read')
        ? { entity_id: state.entity_id, state: state.state, last_updated: state.last_updated } : null;
    } catch { return null; }
  }
  /** Read-only REST GET (home.query): только /api/states, только GET, коды ошибок ha_*. */
  async #restGet<T>(path: string, budgetMs?: number, signal?: AbortSignal): Promise<T> {
    if (!HA_READ_PATHS.has(path)) throw new Error('ha_path_forbidden');
    if (signal?.aborted) throw new Error('ha_cancelled');
    let token: string;
    try { token = this.token(); } catch { throw new Error('ha_token_missing'); }
    const timeout = AbortSignal.timeout(Math.max(1, budgetMs ?? this.options.budgetMs));
    const transportSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const transportError = (error: unknown) => signal?.aborted ? 'ha_cancelled'
      : timeout.aborted || error instanceof Error && error.name === 'TimeoutError' ? 'ha_timeout' : 'ha_connect_failed';
    let r: Response;
    try {
      r = await (this.options.fetch ?? fetch)(this.endpoint(path), { method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal: transportSignal });
    } catch (e) { throw new Error(transportError(e)); }
    if (r.status === 401 || r.status === 403) throw new Error('ha_unauthorized');
    if (!r.ok) throw new Error('ha_request_failed');
    try { return await r.json() as T; }
    catch (e) { throw new Error(e instanceof SyntaxError ? 'ha_invalid_response' : transportError(e)); }
  }
  /** Full REST is needed for name/class matching. Keep the upstream attribute bag here. */
  async readVoiceStates(budgetMs: number, signal?: AbortSignal) {
    const raw = await this.#restGet<unknown>('/api/states', budgetMs, signal);
    if (!Array.isArray(raw)) throw new Error('ha_invalid_response');
    const seen = new Set<string>();
    return raw.map((state: unknown) => {
      if (!state || typeof state !== 'object') throw new Error('ha_invalid_response');
      const { entity_id, state: value, attributes } = state as Record<string, unknown>;
      if (typeof entity_id !== 'string' || !/^[a-z0-9_]+\.[a-z0-9_]+$/.test(entity_id) || seen.has(entity_id) || typeof value !== 'string' ||
          (attributes != null && (typeof attributes !== 'object' || Array.isArray(attributes)))) throw new Error('ha_invalid_response');
      seen.add(entity_id);
      const selected: Record<string, unknown> = {};
      const a = attributes as Record<string, unknown> | undefined;
      if (a) {
        // Preserve the presence of coordinates and group membership, not their values.
        for (const key of ['latitude', 'longitude', 'entity_id']) if (Object.hasOwn(a, key)) selected[key] = true;
        for (const key of ['device_class', 'friendly_name', 'unit_of_measurement', 'battery', 'battery_level', 'current_temperature', 'temperature']) {
          if (typeof a[key] === 'string' || typeof a[key] === 'number') selected[key] = a[key];
        }
      }
      return { entity_id, state: value, attributes: selected };
    });
  }
  /** One-shot catalog utility. Voice routes must obtain a catalog lease instead. */
  async readCatalog(budgetMs?: number): Promise<HaCatalog> {
    const deadline = Date.now() + Math.max(1, budgetMs ?? this.options.budgetMs);
    try { return await this.readCatalogOnce(Math.max(1, deadline - Date.now())); }
    catch (error) {
      const remaining = deadline - Date.now();
      if (!(error instanceof Error) || error.message !== 'ha_disconnected') throw error;
      if (remaining <= 0) throw new Error('ha_connect_failed');
      try { return await this.readCatalogOnce(remaining); }
      catch (retryError) {
        if (retryError instanceof Error && retryError.message === 'ha_disconnected') throw new Error('ha_connect_failed');
        throw retryError;
      }
    }
  }
  /** Independent fresh catalog for write admission; no service calls or subscriptions. */
  async readCatalogOnce(budgetMs: number, signal?: AbortSignal): Promise<HaCatalog> {
    if (signal?.aborted) throw new Error('ha_cancelled');
    let token: string;
    try { token = this.token(); } catch { throw new Error('ha_token_missing'); }
    const commands = HA_READ_COMMANDS;
    return new Promise<HaCatalog>((resolve, reject) => {
      let ws: HomeSocket | undefined;
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (code: string | null, value?: HaCatalog): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        try { ws?.close(); } catch { /* already closed */ }
        if (code) reject(new Error(code)); else resolve(value!);
      };
      const abort = () => finish('ha_cancelled');
      const send = (message: Record<string, unknown>): void => {
        if (done) return;
        try { ws!.send(JSON.stringify(message)); } catch { finish('ha_connect_failed'); }
      };
      timer = setTimeout(() => finish('ha_timeout'), budgetMs);
      signal?.addEventListener('abort', abort, { once: true });
      try { ws = (this.options.socket ?? (url => new WebSocket(url)))(this.endpoint('/api/websocket').replace(/^http/, 'ws')); }
      catch { finish('ha_connect_failed'); return; }
      const results: any[] = [];
      ws.addEventListener('message', event => {
        if (done) return;
        let m: any;
        try { m = JSON.parse(String(event.data)); } catch { return finish('ha_invalid_response'); }
        if (!m || typeof m !== 'object' || Array.isArray(m)) return finish('ha_invalid_response');
        if (m.type === 'auth_required') send({ type: 'auth', access_token: token });
        else if (m.type === 'auth_invalid') finish('ha_unauthorized');
        else if (m.type === 'auth_ok') commands.forEach((type, id) => send({ id: id + 1, type }));
        else if (m.type === 'result') {
          const i = Number(m.id) - 1;
          if (!Number.isSafeInteger(i) || i < 0 || i >= commands.length) return;
          if (results[i]) return finish('ha_invalid_response');
          if (m.success !== true || !Array.isArray(m.result)) return finish('ha_request_failed');
          results[i] = m.result;
          if (commands.every((_, index) => Array.isArray(results[index]))) {
            const catalog = verifiedCatalog(results);
            if (catalog) finish(null, catalog); else finish('ha_invalid_response');
          }
        }
      });
      ws.addEventListener('error', () => finish('ha_disconnected'));
      ws.addEventListener('close', () => finish('ha_disconnected'));
    });
  }
  private stationDenial(stationId: number | undefined, opId: string): HomeResult | undefined {
    let mode: unknown;
    if (typeof stationId === 'number' && Number.isSafeInteger(stationId) && stationId > 0) {
      try { mode = this.options.stationMode?.(stationId); } catch { /* fail closed */ }
    }
    if (mode === 'off' || mode === 'live') return;
    const trial = mode === 'shadow' || mode === 'dry_run';
    const result: HomeResult = {
      outcome: 'rejected', reason: trial ? 'station_dry_run' : 'station_mode_unknown',
      execution: trial ? 'dry_run' : 'none', operation_id: opId, ms: 0,
    };
    try { this.options.auditStationDenial?.(stationId, result); } catch { /* still denied */ }
    return result;
  }
  call(entityId: string, service: string, value: unknown, opId: string, stationId: number | undefined, budgetMs = this.options.budgetMs, signal?: AbortSignal, targetCurrent?: () => boolean): Promise<HomeResult> {
    budgetMs = Math.max(1, Math.min(budgetMs, this.options.budgetMs));
    const stage = (phase: string, extra?: Record<string, unknown>) => {
      try { this.options.auditStage?.(stationId, { operation_id: opId, phase, action: service, entity: entityId, ...extra }); } catch { /* diagnostics cannot send a command */ }
    };
    // Observe the current station mode on redelivery as well; only the
    // original operation can reach the write path, where mode is read again.
    let modeAtEntry: unknown;
    try { if (stationId && Number.isSafeInteger(stationId)) modeAtEntry = this.options.stationMode?.(stationId); } catch { /* fail closed at send */ }
    // Do not fingerprint caller-controlled objects (including toJSON/accessor tricks).
    if ((typeof value === 'number' && !Number.isFinite(value)) || (value !== undefined && typeof value !== 'string' && typeof value !== 'number' &&
      !((service === 'turn_on' || service === 'turn_off') && value && Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === 0))) {
      stage('guard_decided', { reason_code: 'invalid_action_data' });
      return Promise.resolve({ outcome: 'rejected', reason: 'invalid_action_data', execution: 'none', operation_id: opId, ms: 0 });
    }
    const parameter = typeof value === 'string' || typeof value === 'number' ? value : undefined;
    return this.operations.run(entityId, service, { stationId, parameter }, opId, async () => {
      const t0 = Date.now();
      let sent = false;
      const result = (outcome: HomeResult['outcome'], reason: string, state?: HomeState): HomeResult => {
        if (outcome === 'rejected') stage('guard_decided', { reason_code: reason, ...(reason === 'safety_denied' ? { entity: null } : {}) });
        if (outcome === 'unconfirmed' && sent) stage('execution_unconfirmed', { reason_code: reason });
        // The journal needs the verified state, not the upstream attribute bag.
        const verified = state ? { entity_id: state.entity_id, state: state.state, last_updated: state.last_updated } : undefined;
        return { outcome, reason, operation_id: opId, ms: Date.now() - t0, state: verified, ...(!sent ? { execution: 'none' as const } : {}) };
      };
      if (safetyDenied(entityId)) return result('rejected', 'safety_denied');
      const pending = this.uncertain.get(entityId);
      if (pending && pending.until > t0) return result('rejected', 'previous_operation_unconfirmed');
      let listener: ((state: HomeState) => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Total budget includes connection, baseline and confirmation. On expiry no later send.
        const deadline = t0 + budgetMs;
        const work = async (): Promise<HomeResult> => {
          const generation = await this.catalogLease(budgetMs, signal);
          if (!generation.current() || targetCurrent && !targetCurrent()) return result('unavailable', 'catalog_changed');
          const left = deadline - Date.now();
          if (left <= 0 || signal?.aborted) return result('unavailable', 'budget_before_send');
          // A mutation never retries a service call or substitutes a cached catalog for this check.
          const catalog = await this.readCatalogOnce(left, signal);
          const { entity, device } = homeMetadata(catalog, entityId);
          if (safetyDenied(entityId, entity, device)) return result('rejected', 'safety_denied');
          if (!entity || entity.disabled_by || device?.disabled_by || (entity.device_id && !device)) return result('rejected', 'not_found');
          await this.connect();
          const states = await this.request({ type: 'get_states' }) as HomeState[];
          const old = states.find(s => s.entity_id === entityId);
          if (old && safetyDenied(entityId, entity, device, old)) return result('rejected', 'safety_denied');
          const plan = guardHome(entityId, service, parameter, old ?? { entity_id: entityId, state: 'unknown', last_updated: '' }, entity, device);
          if (typeof plan === 'string') return result('rejected', plan);
          if (!old || ['unavailable', 'unknown'].includes(old.state)) return result('unavailable', 'entity_unavailable');
          if (signal?.aborted || Date.now() >= deadline) return result('unavailable', 'budget_before_send');
          if (!generation.current() || targetCurrent && !targetCurrent()) return result('unavailable', 'catalog_changed');
          const synced = homeMetadata(generation.catalog, entityId);
          if (!synced.entity || synced.entity.disabled_by || synced.device?.disabled_by || (synced.entity.device_id && !synced.device) ||
              safetyDenied(entityId, synced.entity, synced.device, old)) return result('rejected', 'safety_denied');
          const targetKey = (c: HaCatalog, e: HaEntity, d?: HaDevice) => {
            const area = c.areas.find(a => a.area_id === (e.area_id || d?.area_id));
            return JSON.stringify([e.id ?? null, e.device_id ?? null, e.area_id ?? null, e.name ?? null, e.original_name ?? null,
              e.aliases ?? [], d?.area_id ?? null, d?.name ?? null, d?.name_by_user ?? null, area?.name ?? null, area?.aliases ?? []]);
          };
          if (targetKey(catalog, entity, device) !== targetKey(generation.catalog, synced.entity, synced.device)) return result('unavailable', 'catalog_changed');
          // Re-read synchronously after HA I/O; no await between this check and the write.
          const deniedAtSend = this.stationDenial(stationId, opId);
          if (deniedAtSend) { stage('guard_decided', { reason_code: deniedAtSend.reason }); return deniedAtSend; }
          if (modeAtEntry !== 'live' && modeAtEntry !== 'off') {
            const trial = modeAtEntry === 'shadow' || modeAtEntry === 'dry_run';
            const reason = trial ? 'station_dry_run' : 'station_mode_unknown';
            stage('guard_decided', { reason_code: reason });
            return { outcome: 'rejected', reason, execution: trial ? 'dry_run' : 'none', operation_id: opId, ms: Date.now() - t0 };
          }
          stage('guard_decided', { reason_code: 'allowed' });
          if (signal?.aborted || Date.now() >= deadline) return result('unavailable', 'budget_before_send');
          if (!generation.current() || targetCurrent && !targetCurrent()) return result('unavailable', 'catalog_changed');
          if (plan.matches(old)) return result('no_change', 'already_desired', old);
          const sentAt = Date.now();
          const confirmation = new Promise<HomeState>(resolve => {
            listener = state => {
              const updated = Date.parse(state.last_updated);
              if (generation.current() && (!targetCurrent || targetCurrent()) && state.entity_id === entityId && !safetyDenied(entityId, entity, device, state) && plan.matches(state) && updated >= sentAt && updated > Date.parse(old.last_updated)) resolve(state);
            };
            this.listeners.add(listener);
          });
          if (!this.socket || !this.ready) return result('unavailable', 'transport_unavailable');
          const request = this.request({ type: 'call_service', domain: entityId.split('.')[0], service: plan.service, target: { entity_id: entityId }, service_data: plan.data }, () => {
            sent = true;
            stage('ha_dispatched', { service: plan.service });
          });
          // A call_service result only acknowledges the RPC. Confirm using state instead.
          void request.catch(() => {});
          if (!sent) return result('unavailable', 'transport_unavailable');
          const state = await confirmation;
          if (!generation.current() || targetCurrent && !targetCurrent()) return result('unconfirmed', 'confirmation_timeout');
          stage('state_verified');
          return result('executed', 'fresh_state_changed', state);
        };
        const outcome = await Promise.race([work(), new Promise<HomeResult>(resolve => {
          timer = setTimeout(() => resolve(result(sent ? 'unconfirmed' : 'unavailable', sent ? 'confirmation_timeout' : 'connection_timeout')), budgetMs);
        })]);
        if (outcome.outcome === 'unconfirmed') this.uncertain.set(entityId, { service, until: Date.now() + 15000 });
        else this.uncertain.delete(entityId);
        return outcome;
      } catch {
        if (sent) this.uncertain.set(entityId, { service, until: Date.now() + 15000 });
        return result(sent ? 'unconfirmed' : 'unavailable', sent ? 'transport_after_send' : 'transport_unavailable');
      }
      finally { if (timer) clearTimeout(timer); if (listener) this.listeners.delete(listener); }
    });
  }
  close(): void {
    this.closed = true;
    this.catalogSync.close();
    if (this.retry) clearTimeout(this.retry);
    this.socket?.close();
    this.operations.close();
  }
}
export function homeMetadata(catalog: HaCatalog, id: string) {
  const entity = catalog.entities.find(e => e.entity_id === id);
  const device = entity?.device_id ? catalog.devices.find(d => d.id === entity.device_id) : undefined;
  return { entity, device };
}
let shared: HaHomeProvider | undefined;
export function getHaHomeProvider(): HaHomeProvider {
  return shared ??= new HaHomeProvider({
    url: config.homeHaUrl, tokenFile: config.homeHaTokenFile, budgetMs: config.homeHaBudgetMs,
    opsDir: config.homeOpsDir,
    // Current contract: stations.alfred_mode is the authoritative per-station trial switch.
    stationMode: id => (db.prepare('SELECT alfred_mode FROM stations WHERE id = ?').get(id) as { alfred_mode: string } | undefined)?.alfred_mode,
    auditStationDenial: (id, result) => audit('home.write_denied', {
      reason: result.reason, execution: result.execution, operation_id: result.operation_id,
    }, id),
    auditStage: (id, { phase, ...meta }) => audit(String(phase), meta, id),
  });
}
export function startHomeCatalog(): () => void {
  if (config.homeHaUrl && config.homeHaTokenFile) getHaHomeProvider().startCatalog();
  return () => shared?.close();
}
