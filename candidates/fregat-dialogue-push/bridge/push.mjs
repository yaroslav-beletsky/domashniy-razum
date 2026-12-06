import fs from 'node:fs';
import https from 'node:https';
import tls from 'node:tls';
import { createPrivateKey, sign } from 'node:crypto';
import { agentBaseUrl } from './allow.mjs';
import { dialogueSnapshot } from './projection.mjs';

const BASE = '/api/station_llm/dialogue-push/v1';
const DOMAIN = Buffer.from(`station-llm-dialogue-v1\nPOST\n${BASE}/snapshot\n`);
const TARGET = Object.freeze({ id: 10, device: '192.168.88.27-5555' });
const MAX_BODY = 32_000;
const hex64 = (value) => typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value);

function file(path, secret = false) {
  if (!path?.startsWith('/')) throw new Error();
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (secret && stat.mode & 0o077)) throw new Error();
    const bytes = Buffer.alloc(32769);
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (!size || size >= bytes.length) throw new Error();
    return bytes.subarray(0, size);
  } finally { fs.closeSync(fd); }
}

function destination(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
  return url;
}

export function coreTransport(origin, ca) {
  const url = destination(origin);
  const secureContext = tls.createSecureContext({ ca, minVersion: 'TLSv1.2' });
  return (endpoint, body, extra, status, limit) => new Promise((resolve, reject) => {
    const req = https.request(new URL(`${BASE}/${endpoint}`, url), {
      method: 'POST', secureContext, rejectUnauthorized: true, agent: false,
      signal: AbortSignal.timeout(3500),
      headers: { 'content-length': body.length, ...extra },
    }, (res) => {
      if (res.statusCode !== status || (limit && res.headers['content-type']?.split(';')[0] !== 'application/json')) {
        res.destroy(); reject(new Error()); return;
      }
      let total = 0;
      const chunks = [];
      res.on('data', (part) => {
        total += part.length;
        if (total > limit) { res.destroy(); reject(new Error()); }
        else chunks.push(part);
      });
      res.on('error', () => reject(new Error()));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', () => reject(new Error()));
    req.end(body);
  });
}

export async function internalJson(base, token, endpoint, signal = AbortSignal.timeout(3500)) {
  const res = await fetch(`${base}${endpoint}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    redirect: 'error', signal,
  });
  if (!res.ok) { await res.body?.cancel(); throw new Error(); }
  let total = 0;
  const parts = [];
  const reader = res.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 5_000_000) throw new Error();
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts));
  } finally { await reader.cancel().catch(() => {}); }
}

export function createDelivery({ transport, inventory, audit, key, secrets = [], now = Date.now }) {
  let busy = false;
  return async () => {
    if (busy) return false;
    busy = true;
    try {
      const hello = JSON.parse(await transport('challenge', Buffer.alloc(0), {}, 200, 128));
      if (!hello || Object.keys(hello).length !== 1 || !hex64(hello.challenge)) return false;
      const stations = await inventory();
      if (!Array.isArray(stations)) return false;
      const matching = stations.filter((s) => s?.id === TARGET.id || s?.device === TARGET.device);
      if (matching.length !== 1 || matching[0].id !== TARGET.id || matching[0].device !== TARGET.device) return false;
      const rows = await audit();
      if (!Array.isArray(rows) || rows.length > 200) return false;
      const captured = now();
      const body = Buffer.from(JSON.stringify({ v: 1, device: TARGET.device, captured_ms: captured,
        ...dialogueSnapshot(rows, TARGET, captured, secrets) }));
      if (body.length > MAX_BODY) return false;
      const signature = sign(null, Buffer.concat([DOMAIN, Buffer.from(`${hello.challenge}\n`), body]), key);
      await transport('snapshot', body, { 'content-type': 'application/json',
        'x-dialogue-challenge': hello.challenge, 'x-dialogue-signature': signature.toString('hex') }, 204, 0);
      return true;
    } catch { return false; } // Never log headers, bodies, errors, URL or PEM.
    finally { busy = false; }
  };
}

export function startDialoguePush(config, env = process.env) {
  if (env.HA_DIALOGUE_PUSH !== '1') return;
  try {
    const agent = agentBaseUrl(config.agentBaseUrl, config.agentAllow);
    if (!agent || !config.agentToken) return;
    const key = createPrivateKey(file(env.HA_DIALOGUE_PUSH_PRIVATE_KEY_FILE, true));
    if (key.asymmetricKeyType !== 'ed25519') return;
    const transport = coreTransport(env.HA_DIALOGUE_PUSH_ORIGIN, file(env.HA_DIALOGUE_PUSH_CA_FILE));
    const deliver = createDelivery({ transport, key, secrets: [config.haToken, config.agentToken],
      inventory: () => internalJson(agent, config.agentToken, '/admin/stations'),
      audit: () => internalJson(agent, config.agentToken, '/admin/audit?limit=200') });
    void deliver();
    setInterval(() => { void deliver(); }, 12_000).unref();
  } catch { /* Optional, fail closed; existing bridge API is unaffected. */ }
}
