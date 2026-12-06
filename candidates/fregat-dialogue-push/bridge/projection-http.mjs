import fs from 'node:fs';
import { createPublicKey, verify } from 'node:crypto';
import { AUTH, LIMIT, ORIGIN, PATH, STATIONS, signedRequest } from './projection-protocol.mjs';
import { dialogueSnapshot } from './projection.mjs';
import { internalJson } from './push.mjs';
import { agentBaseUrl } from './allow.mjs';

const MAX_AGE = 10_000;
const FUTURE = 2_000;
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');

export function projectionRoute(config, env = process.env) {
  if (env.HA_DIALOGUE_PROJECTION !== '1' || config.port !== 4120) return null;
  try {
    const path = env.HA_DIALOGUE_PROJECTION_PUBLIC_FILE;
    if (!path?.startsWith('/')) return null;
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let raw;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size !== 32 || (st.mode & 0o022)) return null;
      raw = Buffer.alloc(33);
      if (fs.readSync(fd, raw, 0, raw.length, 0) !== 32) return null;
    } finally { fs.closeSync(fd); }
    const key = createPublicKey({ key: Buffer.concat([SPKI, raw.subarray(0, 32)]), type: 'spki', format: 'der' });
    const agent = agentBaseUrl(config.agentBaseUrl, config.agentAllow);
    if (!agent || !config.agentToken) return null;
    const read = (path, signal) => internalJson(agent, config.agentToken, path, signal);
    return createProjectionHandler({ key, secrets: [config.agentToken, config.haToken],
      inventory: signal => read('/admin/stations', signal),
      audit: signal => read('/admin/audit?limit=200', signal) });
  } catch { return null; }
}

export function createProjectionHandler({ key, inventory, audit, secrets = [], now = Date.now, capacity = 128 }) {
  const boot = now();
  const nonces = new Map();
  let latest = boot, clockOK = true, busy = false;
  return async (req, res) => {
    const reply = (status, body) => {
      if (res.destroyed) return;
      res.writeHead(status, { connection: 'close', 'cache-control': 'no-store, private', 'x-content-type-options': 'nosniff',
        'content-length': body?.length ?? 0, ...(body ? { 'content-type': 'application/json' } : {}) });
      res.end(body);
    };
    if (req.method !== 'POST') return reply(405);
    const values = name => req.headersDistinct[name] ?? [];
    if (req.url !== PATH || !req.socket.encrypted || values('host').length !== 1 || req.headers.host !== new URL(ORIGIN).host
      || values('content-length').length !== 1 || req.headers['content-length'] !== '0'
      || ['transfer-encoding', 'expect', 'authorization'].some(name => values(name).length)
      || AUTH.some(name => values(name).length !== 1)) return reply(403);
    const [time, nonce, sig, station] = AUTH.map(name => values(name)[0]);
    if (!Object.hasOwn(STATIONS, station)) return reply(403);
    const target = { id: Number(station), device: STATIONS[station] };
    const at = now();
    if (at < latest) clockOK = false;
    latest = at;
    // Startup fence rejects requests that could have been accepted by the prior process.
    if (!clockOK || !/^\d{13}$/.test(time) || +time <= boot + FUTURE || +time < at - MAX_AGE || +time > at + FUTURE
      || !/^[0-9a-f]{64}$/.test(nonce) || !/^[0-9a-f]{128}$/.test(sig)
      || !verify(null, signedRequest(time, nonce, station), key, Buffer.from(sig, 'hex'))) return reply(403);
    for (const [used, until] of nonces) if (until < at) nonces.delete(used);
    if (nonces.has(nonce)) return reply(403);
    if (nonces.size >= capacity) return reply(503); // Never evict a live entry.
    nonces.set(nonce, +time + MAX_AGE);
    if (busy) return reply(503);
    busy = true;
    const abort = new AbortController();
    const disconnect = () => abort.abort();
    res.once('close', disconnect);
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(2200)]);
    try {
      const stations = await inventory(signal);
      signal.throwIfAborted();
      if (!Array.isArray(stations)) return reply(503);
      const matches = stations.filter(s => String(s?.id) === station || s?.device === target.device);
      if (matches.length !== 1 || matches[0].id !== target.id || matches[0].device !== target.device) return reply(503);
      const rows = await audit(signal);
      signal.throwIfAborted();
      if (!Array.isArray(rows) || rows.length > 200) return reply(503);
      const captured_ms = now();
      if (captured_ms < at) { clockOK = false; return reply(503); }
      const { heard, speech } = dialogueSnapshot(rows, target, captured_ms, secrets);
      const body = Buffer.from(JSON.stringify({ station_id: target.id, device: target.device, captured_ms, heard, speech }));
      if (body.length > LIMIT) return reply(503);
      reply(200, body);
    } catch { reply(503); }
    finally { res.off('close', disconnect); busy = false; }
  };
}

export function withProjection(fallback, projection) {
  return (req, res) => {
    if (req.url === PATH && projection) return projection(req, res);
    return fallback(req, res);
  };
}
