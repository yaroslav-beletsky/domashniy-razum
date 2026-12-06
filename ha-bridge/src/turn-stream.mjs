import { once } from 'node:events';

const CURSOR = /^([1-9]\d{0,9})\.([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.([1-9]\d{0,15})$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const BACKENDS = new Set(['litellm', 'openclaw', 'legacy', 'alfred', 'ha', 'yandex_service', 'lanes', 'marker', 'dry_run', 'local']);
const FAILURES = new Set(['route_rejected', 'backend_unavailable', 'model_failed', 'reply_http_error', 'reply_disconnected', 'internal_error']);

export const validCursor = (cursor) => typeof cursor === 'string' && CURSOR.test(cursor) && cursor === cursor.trim() && Number.isSafeInteger(Number(cursor.split('.').at(-1)));

function safeFrame(id, block) {
  if (block === ': keep-alive') return ': keep-alive\n\n';
  const lines = block.split('\n');
  if (lines.length === 2 && lines[0] === 'event: reset' && lines[1].startsWith('data: ')) {
    const r = JSON.parse(lines[1].slice(6));
    if (r?.station_id !== id || !Number.isSafeInteger(r.seq) || r.seq < 0 || Object.hasOwn(r, 'call') || !['cursor_expired', 'cursor_reset'].includes(r.code)) throw Error('bad_frame');
    return `event: reset\ndata: ${JSON.stringify({ station_id: id, seq: r.seq, code: r.code })}\n\n`;
  }
  if (lines.length !== 3 || !lines[0].startsWith('id: ') || !lines[1].startsWith('event: ') || !lines[2].startsWith('data: ')) throw Error('bad_frame');
  const cursor = lines[0].slice(4);
  const token = validCursor(cursor) && CURSOR.exec(cursor);
  const type = lines[1].slice(7);
  const e = JSON.parse(lines[2].slice(6));
  if (!token || token[1] !== String(id) || e?.station_id !== id || !Number.isSafeInteger(e.seq) || e.seq !== Number(token[3])) throw Error('bad_frame');
  if (Object.hasOwn(e, 'call') && !(e.kind === 'stage.failed' && e.code === 'model_failed')) throw Error('bad_frame');
  const safe = { station_id: id, seq: e.seq };
  {
    if (type !== 'turn' || e.seq < 1 || typeof e.turn_id !== 'string' || e.turn_id.length !== 36 || !UUID.test(e.turn_id) || !Number.isSafeInteger(e.ts_ms) || e.ts_ms < 0) throw Error('bad_frame');
    Object.assign(safe, { turn_id: e.turn_id, ts_ms: e.ts_ms, kind: e.kind });
    switch (e.kind) {
      case 'asr.received':
      case 'reply.sent': break;
      case 'route.selected':
        if (!BACKENDS.has(e.backend)) throw Error('bad_frame');
        safe.backend = e.backend;
        break;
      case 'model.started':
      case 'model.finished':
        if (e.backend !== 'litellm') throw Error('bad_frame');
        safe.backend = e.backend;
        break;
      case 'stage.failed':
        if (!FAILURES.has(e.code)) throw Error('bad_frame');
        safe.code = e.code;
        if (e.code === 'model_failed') {
          if (!Number.isSafeInteger(e.call) || e.call <= 0) throw Error('bad_frame');
          safe.call = e.call;
        }
        break;
      default: throw Error('bad_frame');
    }
  }
  return `id: ${cursor}\nevent: ${type}\ndata: ${JSON.stringify(safe)}\n\n`;
}

export async function forwardTurnStream({ agent, req, res, id, cursor, drainMs = 3000, firstReadMs = 5000, idleMs = 25_000 }) {
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  res.once('close', abort);
  res.once('error', abort);
  req?.once('aborted', abort);
  let idle;
  let drain;
  try {
    if (res.destroyed) return;
    const upstream = await agent.turnStream?.(id, cursor, ctrl.signal);
    if (upstream?.status === 404) return 404;
    if (!upstream?.ok || !upstream.body || !/^text\/event-stream(?:;|$)/i.test(upstream.headers.get('content-type') ?? '')) {
      return upstream?.status === 429 ? 429 : 502;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff',
    });
    res.flushHeaders();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let pending = '';
    const armIdle = (ms) => { clearTimeout(idle); idle = setTimeout(abort, ms); idle.unref(); };
    armIdle(firstReadMs);
    let hasFrame = false;
    for await (const chunk of upstream.body) {
      pending += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = pending.indexOf('\n\n')) >= 0) {
        if (end > 2048) throw Error('frame_too_large');
        const frame = safeFrame(id, pending.slice(0, end));
        pending = pending.slice(end + 2);
        hasFrame = true;
        clearTimeout(idle);
        if (!res.write(frame)) {
          drain = setTimeout(abort, drainMs);
          drain.unref();
          await once(res, 'drain', { signal: ctrl.signal });
          clearTimeout(drain);
        }
      }
      if (pending.length > 2048) throw Error('frame_too_large');
      if (hasFrame) { armIdle(idleMs); hasFrame = false; }
    }
    res.end();
  } catch {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else return 502;
  } finally {
    clearTimeout(idle);
    clearTimeout(drain);
    ctrl.abort();
    res.off('close', abort);
    res.off('error', abort);
    req?.off('aborted', abort);
  }
}
