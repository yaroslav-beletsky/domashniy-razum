import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';

const backends = ['litellm', 'openclaw', 'legacy', 'alfred', 'ha', 'yandex_service', 'lanes', 'marker', 'dry_run', 'local'] as const;
type Backend = typeof backends[number];
const failures = ['route_rejected', 'backend_unavailable', 'model_failed', 'reply_http_error', 'reply_disconnected', 'internal_error'] as const;
type Failure = typeof failures[number];
type ModelBackend = 'litellm';
type Event = { station_id: number; seq: number; turn_id: string; ts_ms: number } & (
  { kind: 'asr.received' | 'reply.sent' }
  | { kind: 'route.selected'; backend: Backend }
  | { kind: 'model.started' | 'model.finished'; backend: ModelBackend }
  | { kind: 'stage.failed'; code: Failure; call?: number }
);
type Emit = Event extends infer E ? E extends Event ? Omit<E, 'station_id' | 'seq' | 'turn_id' | 'ts_ms'> : never : never;
type Bucket = { seq: number; records: Event[]; listeners: Set<() => void> };
const context = new AsyncLocalStorage<{ station: number; turn: string; route?: Backend; call: number }>();
const buckets = new Map<number, Bucket>();
const RETENTION = 256;
const epoch = randomUUID();
let streams = 0;
export const realtimeEnabled = () => process.env.TURN_STREAM_ENABLED === '1';

function bucket(station: number) {
  let b = buckets.get(station);
  if (!b) {
    b = { seq: 0, records: [], listeners: new Set() };
    buckets.set(station, b);
  }
  return b;
}

function append(ctx: NonNullable<ReturnType<typeof context.getStore>>, fields: Emit) {
  const b = bucket(ctx.station);
  const event: Event = { ...fields, station_id: ctx.station, seq: ++b.seq, turn_id: ctx.turn, ts_ms: Date.now() };
  b.records.push(event);
  if (b.records.length > RETENTION) b.records.shift();
  for (const listener of b.listeners) listener();
}

export function withVoiceTurn<T>(station: number, res: Response, run: () => T): T {
  if (!realtimeEnabled()) return run();
  const ctx = { station, turn: randomUUID(), call: 0 };
  append(ctx, { kind: 'asr.received' });
  res.once('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300) append(ctx, { kind: 'reply.sent' });
    else append(ctx, { kind: 'stage.failed', code: 'reply_http_error' });
  });
  res.once('close', () => {
    if (!res.writableFinished) append(ctx, { kind: 'stage.failed', code: 'reply_disconnected' });
  });
  return context.run(ctx, run);
}

export function selectedRoute(backend: Backend) {
  const ctx = context.getStore();
  if (!ctx || !backends.includes(backend) || ctx.route === backend) return;
  ctx.route = backend;
  append(ctx, { kind: 'route.selected', backend });
}

export function failedStage(code: Failure) {
  const ctx = context.getStore();
  if (ctx && failures.includes(code)) append(ctx, { kind: 'stage.failed', code });
}

/** Started at the outgoing chat request; success only after that response is read. */
export function startModelCall(backend: ModelBackend): (ok: boolean) => void {
  const ctx = context.getStore();
  if (!ctx || backend !== 'litellm') return () => {};
  const call = ++ctx.call;
  append(ctx, { kind: 'model.started', backend });
  let finished = false;
  return (ok) => {
    if (finished) return;
    finished = true;
    if (!ok) append(ctx, { kind: 'stage.failed', code: 'model_failed', call });
    append(ctx, { kind: 'model.finished', backend });
  };
}

export const CURSOR_RE = /^[1-9]\d{0,9}\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.[1-9]\d{0,15}$/;

export function serveTurnStream(station: number, cursor: string | undefined, res: Response, drainMs = 3000) {
  if (streams >= 128) { res.sendStatus(429); return; }
  const b = bucket(station);
  if (b.listeners.size >= 16) { res.sendStatus(429); return; }
  const oldest = b.records[0]?.seq ?? 1;
  const id = (seq: number) => `${station}.${epoch}.${seq}`;
  let after = oldest - 1;
  let reset: 'cursor_expired' | 'cursor_reset' | undefined;
  if (cursor) {
    const [sid, cursorEpoch, seq] = cursor.split('.');
    if (sid !== String(station) || cursorEpoch !== epoch || Number(seq) > b.seq) reset = 'cursor_reset';
    else if (Number(seq) < oldest - 1) reset = 'cursor_expired';
    else after = Number(seq);
  }

  res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
  let stopped = false;
  let blocked = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  streams++;
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    streams--;
    clearTimeout(timer);
    clearInterval(heartbeat);
    b.listeners.delete(pump);
    if (b.seq === 0 && b.listeners.size === 0) buckets.delete(station);
    res.off('drain', drained);
    res.req.off('aborted', abort);
  };
  const abort = () => { cleanup(); res.destroy(); };
  const write = (value: string) => {
    if (stopped || blocked) return;
    if (res.destroyed) { cleanup(); return; }
    try { blocked = !res.write(value); } catch { abort(); return; }
    if (blocked) {
      timer = setTimeout(abort, drainMs);
      timer.unref();
    }
  };
  const pump = () => {
    if (stopped || blocked) return;
    if (after < (b.records[0]?.seq ?? 1) - 1) { abort(); return; }
    for (const event of b.records) {
      if (event.seq <= after) continue;
      after = event.seq;
      write(`id: ${id(event.seq)}\nevent: turn\ndata: ${JSON.stringify(event)}\n\n`);
      if (blocked || stopped) break;
    }
  };
  const drained = () => { clearTimeout(timer); blocked = false; pump(); };
  const heartbeat = setInterval(() => write(': keep-alive\n\n'), 10_000);
  heartbeat.unref();
  res.once('close', cleanup);
  res.once('finish', cleanup);
  res.once('error', abort);
  res.req.once('aborted', abort);
  res.on('drain', drained);
  // Replay + subscribe in one synchronous JS tick: no await / no lost window.
  b.listeners.add(pump);
  try { res.flushHeaders(); } catch { abort(); return; }
  if (reset) write(`event: reset\ndata: ${JSON.stringify({ station_id: station, seq: after, code: reset })}\n\n`);
  else write(': keep-alive\n\n');
  pump();
}
