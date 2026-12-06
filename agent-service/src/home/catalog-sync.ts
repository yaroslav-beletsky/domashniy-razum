import { performance } from 'node:perf_hooks';
import type { HaCatalog, HomeSocket } from './ha.js';

export const HA_READ_COMMANDS = ['config/area_registry/list', 'config/device_registry/list', 'config/entity_registry/list'] as const;
export const HA_REGISTRY_EVENTS = ['area_registry_updated', 'device_registry_updated', 'entity_registry_updated'] as const;
export type CatalogLease = { catalog: HaCatalog; current: () => boolean };
type Code = 'ha_catalog_syncing' | 'ha_catalog_changed' | 'ha_catalog_expired' | 'ha_disconnected' | 'ha_timeout' | 'ha_connect_failed' | 'ha_token_missing' | 'ha_unauthorized' | 'ha_request_failed' | 'ha_invalid_response';
type Timer = ReturnType<typeof setTimeout>;
export type CatalogSocket = HomeSocket & { heartbeat?: {
  ping(nonce: Buffer): void;
  onPong(listener: (nonce: Buffer) => void): void;
  terminate(): void;
} };
interface Session {
  ws: CatalogSocket;
  phase: 'auth_required' | 'auth_ok' | 'subscribing' | 'ready';
  subscriptions: Set<number>;
  seq: number;
  pingTimer?: Timer;
  pongTimer?: Timer;
  probe?: { nonce: Buffer; deadline: number };
  batch?: { generation: number; first: number; deadline: number; rows: unknown[][] };
}

export function verifiedCatalog(rows: unknown[][]): HaCatalog | undefined {
  const keys = ['area_id', 'id', 'entity_id'];
  for (const [i, list] of rows.entries()) {
    const seen = new Set<string>();
    for (const row of list) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return;
      const rec = row as Record<string, unknown>;
      const key = rec[keys[i]];
      if (typeof key !== 'string' || !key || seen.has(key)) return;
      seen.add(key);
      const fields = i === 0 ? ['name'] : i === 1 ? ['name', 'name_by_user', 'model', 'manufacturer', 'device_class', 'area_id']
        : ['id', 'name', 'original_name', 'device_id', 'area_id', 'entity_category', 'device_class', 'original_device_class'];
      if ((i === 0 && typeof rec.name !== 'string') || fields.some(k => rec[k] != null && typeof rec[k] !== 'string')) return;
      if (rec.aliases != null && (!Array.isArray(rec.aliases) || rec.aliases.some(a => typeof a !== 'string' && !(i === 2 && a === null)))) return;
      if (Array.isArray(rec.aliases)) Object.freeze(rec.aliases);
      Object.freeze(row);
    }
    Object.freeze(list);
  }
  return Object.freeze({ areas: rows[0], devices: rows[1], entities: rows[2] }) as HaCatalog;
}

/** Registry subscriptions and complete reloads share one read-only session.
 * A lease is a capability to use exactly one catalog generation, not a TTL fallback. */
export class HaCatalogSync {
  private session?: Session;
  private generation = 0;
  private snapshot?: CatalogLease;
  private reason: Code = 'ha_catalog_syncing';
  private wake?: Timer;
  private deadline?: Timer;
  private closed = false;
  private failures = 0;
  private readonly waiters = new Set<() => void>();
  constructor(private readonly options: {
    socket: () => CatalogSocket; token: () => string; budgetMs: number;
    ttlMs?: number; debounceMs?: number; reconnectMs?: number; now?: () => number; random?: () => number;
    pingMs?: number; pongMs?: number;
  }) {}

  private now() { return this.options.now?.() ?? performance.now(); }
  private timer(fn: () => void, ms: number) { const t = setTimeout(fn, ms); t.unref(); return t; }
  private notify() { for (const fn of this.waiters) fn(); }
  private invalidate(reason: Code) {
    this.generation++;
    this.snapshot = undefined;
    this.reason = reason;
  }
  start() { if (!this.closed && !this.session && !this.wake) this.connect(); }

  async acquire(budgetMs: number, signal?: AbortSignal): Promise<CatalogLease> {
    if (signal?.aborted) throw new Error('ha_cancelled');
    this.start();
    const current = this.snapshot;
    if (current?.current()) return current;
    if (this.closed || !this.session) throw new Error(this.reason);
    return new Promise((resolve, reject) => {
      const finish = (lease?: CatalogLease, reason = this.reason as string) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        signal?.removeEventListener('abort', abort);
        if (lease) resolve(lease); else reject(new Error(reason));
      };
      const abort = () => finish(undefined, 'ha_cancelled');
      const check = () => {
        const lease = this.snapshot;
        if (lease?.current()) finish(lease);
        else if (!this.session || this.closed) finish();
      };
      const timer = setTimeout(() => finish(), Math.max(1, budgetMs));
      this.waiters.add(check);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  private connect() {
    let token: string, ws: CatalogSocket;
    try { token = this.options.token(); if (!token) throw new Error(); }
    catch { this.drop('ha_token_missing'); return; }
    try { ws = this.options.socket(); }
    catch { this.drop('ha_connect_failed'); return; }
    const s: Session = { ws, phase: 'auth_required', subscriptions: new Set(), seq: HA_REGISTRY_EVENTS.length };
    this.session = s;
    this.deadline = this.timer(() => this.drop('ha_timeout'), this.options.budgetMs);
    ws.addEventListener('error', () => { if (this.session === s) this.drop('ha_disconnected'); });
    ws.addEventListener('close', () => { if (this.session === s) this.drop('ha_disconnected'); });
    ws.heartbeat?.onPong(nonce => {
      if (this.session !== s || !s.probe) return;
      if (this.now() >= s.probe.deadline) { this.drop('ha_disconnected'); return; }
      if (!s.probe.nonce.equals(nonce)) return;
      s.probe = undefined;
      clearTimeout(s.pongTimer);
      this.schedulePing(s);
    });
    ws.addEventListener('message', e => {
      if (this.session !== s) return;
      let m: any;
      try { m = JSON.parse(String(e.data)); } catch { this.drop('ha_invalid_response'); return; }
      if (!m || typeof m !== 'object' || Array.isArray(m)) { this.drop('ha_invalid_response'); return; }
      if (m.type === 'auth_required' && s.phase === 'auth_required') {
        s.phase = 'auth_ok'; this.send(s, { type: 'auth', access_token: token }); token = ''; return;
      }
      if (m.type === 'auth_invalid') { this.drop('ha_unauthorized'); return; }
      if (m.type === 'auth_ok' && s.phase === 'auth_ok') {
        s.phase = 'subscribing';
        this.schedulePing(s);
        HA_REGISTRY_EVENTS.forEach((event_type, i) => this.send(s, { id: i + 1, type: 'subscribe_events', event_type }));
        return;
      }
      if (!Number.isSafeInteger(m.id)) return;
      const event = HA_REGISTRY_EVENTS[m.id - 1];
      if (event && m.type === 'event') {
        if (m.event?.event_type !== event) { this.drop('ha_invalid_response'); return; }
        this.invalidate('ha_catalog_changed');
        if (s.phase === 'ready' && !s.batch) this.refreshSoon(s);
        return;
      }
      if (m.type !== 'result') return;
      if (event && s.phase === 'subscribing') {
        if (m.success !== true) { this.drop('ha_request_failed'); return; }
        s.subscriptions.add(m.id);
        if (s.subscriptions.size === HA_REGISTRY_EVENTS.length) {
          clearTimeout(this.deadline);
          s.phase = 'ready';
          this.refresh(s);
        }
        return;
      }
      const batch = s.batch;
      if (!batch || m.id < batch.first || m.id >= batch.first + HA_READ_COMMANDS.length) return;
      if (this.now() >= batch.deadline) { this.drop('ha_timeout'); return; }
      if (m.success !== true) { this.drop('ha_request_failed'); return; }
      if (!Array.isArray(m.result) || batch.rows[m.id - batch.first]) { this.drop('ha_invalid_response'); return; }
      batch.rows[m.id - batch.first] = m.result;
      if (!HA_READ_COMMANDS.every((_, i) => batch.rows[i])) return;
      s.batch = undefined;
      clearTimeout(this.deadline);
      if (batch.generation !== this.generation) { this.refreshSoon(s); return; }
      const catalog = verifiedCatalog(batch.rows);
      if (!catalog) { this.drop('ha_invalid_response'); return; }
      const ttl = this.options.ttlMs ?? 30_000;
      const expires = this.now() + ttl;
      const lease: CatalogLease = Object.freeze({ catalog, current: () => this.session === s && this.snapshot === lease && this.now() < expires
        && (!s.probe || this.now() < s.probe.deadline) });
      this.snapshot = lease;
      this.failures = 0;
      this.notify();
      this.wake = this.timer(() => {
        this.wake = undefined;
        if (this.session !== s) return;
        this.invalidate('ha_catalog_expired');
        this.refresh(s);
      }, ttl);
    });
  }

  private schedulePing(s: Session) {
    const heartbeat = s.ws.heartbeat;
    if (!heartbeat) return;
    // Keep a margin below the local relay's 8 s upstream idle timeout.
    s.pingTimer = this.timer(() => {
      if (this.session !== s) return;
      const nonce = Buffer.alloc(8);
      nonce.writeBigUInt64BE(BigInt(++s.seq));
      const wait = this.options.pongMs ?? 2_000;
      s.probe = { nonce, deadline: this.now() + wait };
      s.pongTimer = this.timer(() => { if (this.session === s) this.drop('ha_disconnected'); }, wait);
      try { heartbeat.ping(nonce); } catch { this.drop('ha_disconnected'); }
    }, this.options.pingMs ?? 3_000);
  }

  private send(s: Session, body: object) {
    if (this.session !== s) return;
    try { s.ws.send(JSON.stringify(body)); } catch { this.drop('ha_disconnected'); }
  }

  private refreshSoon(s: Session) {
    clearTimeout(this.wake);
    this.wake = this.timer(() => { this.wake = undefined; this.refresh(s); }, this.options.debounceMs ?? 50);
  }

  private refresh(s: Session) {
    if (this.session !== s || s.batch) return;
    const first = s.seq + 1;
    s.seq += HA_READ_COMMANDS.length;
    s.batch = { first, generation: this.generation, deadline: this.now() + this.options.budgetMs, rows: [] };
    this.deadline = this.timer(() => this.drop('ha_timeout'), this.options.budgetMs);
    HA_READ_COMMANDS.forEach((type, i) => this.send(s, { id: first + i, type }));
  }

  private drop(code: Code) {
    const s = this.session;
    this.session = undefined;
    clearTimeout(this.deadline);
    clearTimeout(this.wake);
    this.wake = undefined;
    this.invalidate(code);
    clearTimeout(s?.pingTimer);
    clearTimeout(s?.pongTimer);
    try {
      if (!this.closed && s?.ws.heartbeat) s.ws.heartbeat.terminate();
      else s?.ws.close();
    } catch { /* already closed */ }
    this.notify();
    if (this.closed) return;
    const max = Math.min(30_000, (this.options.reconnectMs ?? 500) * 2 ** Math.min(this.failures++, 10));
    const delay = Math.max(1, Math.floor(max * (0.5 + (this.options.random ?? Math.random)() * 0.5)));
    this.wake = this.timer(() => { this.wake = undefined; this.start(); }, delay);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.drop('ha_disconnected');
  }
}
