import fs from 'node:fs';
import dns from 'node:dns';
import https from 'node:https';
import tls from 'node:tls';
import { createPrivateKey, createPublicKey, randomBytes, sign, X509Certificate } from 'node:crypto';
import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AUTH, LIMIT, ORIGIN, PATH, STATIONS, signedRequest } from '../bridge/projection-protocol.mjs';

const BASE = '/api/station_llm/dialogue-push/v1';
const DOMAIN = Buffer.from(`station-llm-dialogue-v1\nPOST\n${BASE}/snapshot\n`);
const TARGET = Object.freeze({ host: 'ha.home.ru', ip: '192.168.88.116', source: '192.168.88.207', port: 443 });
const bad = () => new Error('dialogue request rejected');

function exact(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(k => Object.hasOwn(value, k));
}

function fixedPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) throw bad();
  return path;
}

function regular(path, privateFile = false) {
  const fd = fs.openSync(fixedPath(path), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o022) || (privateFile && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o400))) throw bad();
    const buf = Buffer.alloc(32769);
    let size = 0;
    while (size < buf.length) {
      const read = fs.readSync(fd, buf, size, buf.length - size, size);
      if (!read) break;
      size += read;
    }
    if (!size || size >= buf.length) throw bad();
    return buf.subarray(0, size);
  } finally { fs.closeSync(fd); }
}

export function coreTransport(ca, target = TARGET, lookup = dns.lookup) {
  const secureContext = tls.createSecureContext({ ca, minVersion: 'TLSv1.2' });
  return (endpoint, body, headers, status, limit) => new Promise((resolve, reject) => {
    // Per-request agent, with no proxy configuration, and no global trust store.
    const agent = new https.Agent({ keepAlive: false });
    const finish = (error, value) => { agent.destroy(); error ? reject(bad()) : resolve(value); };
    const req = https.request({ hostname: target.host, port: target.port, servername: target.host,
      localAddress: target.source, family: 4, autoSelectFamily: false,
      lookup(host, _options, cb) {
        lookup(host, { family: 4, all: true }, (err, addresses) => {
          if (err || !addresses?.length || addresses.some(a => a.family !== 4 || a.address !== target.ip)) return cb(bad());
          cb(null, target.ip, 4);
        });
      },
      method: 'POST', path: `${BASE}/${endpoint}`, secureContext, rejectUnauthorized: true, agent,
      signal: AbortSignal.timeout(3500), headers: { ...headers, 'content-length': body.length },
    }, res => {
      // No redirect handling and no HTTP transport for Core.
      if (res.statusCode !== status || (limit && res.headers['content-type']?.split(';')[0] !== 'application/json')) return finish(true);
      let total = 0;
      const parts = [];
      res.on('data', part => {
        total += part.length;
        if (total > limit) finish(true);
        else parts.push(part);
      });
      res.on('error', () => finish(true));
      res.on('end', () => finish(total > limit, Buffer.concat(parts)));
    });
    req.on('error', () => finish(true));
    req.end(body);
  });
}

export function projectedSource(ca, key, origin = ORIGIN, now = Date.now, source = TARGET.source) {
  const { hostname, port } = new URL(origin);
  const secureContext = tls.createSecureContext({ ca, minVersion: 'TLSv1.2' });
  return station => new Promise((resolve, reject) => {
    if (!Number.isInteger(station) || !Object.hasOwn(STATIONS, station)) return reject(bad());
    const time = String(now());
    const nonce = randomBytes(32).toString('hex');
    const sig = sign(null, signedRequest(time, nonce, station), key).toString('hex');
    const agent = new https.Agent({ keepAlive: false });
    const parts = [];
    let size = 0;
    const fail = () => { agent.destroy(); reject(bad()); };
    const req = https.request({ hostname, port, path: PATH, method: 'POST', family: 4, localAddress: source,
      agent, secureContext, rejectUnauthorized: true, signal: AbortSignal.timeout(3000),
      checkServerIdentity: (_host, cert) => {
        try { if (new X509Certificate(cert.raw).checkIP(hostname)) return undefined; } catch { /* fail closed */ }
        return bad();
      },
      headers: { host: new URL(ORIGIN).host, 'content-length': 0, [AUTH[0]]: time, [AUTH[1]]: nonce, [AUTH[2]]: sig, [AUTH[3]]: String(station) },
    }, res => {
      const length = res.headers['content-length'];
      if (res.statusCode !== 200 || res.headers['content-type'] !== 'application/json'
        || res.headers['content-encoding'] || !/^\d{1,5}$/.test(length ?? '') || +length > LIMIT) return fail();
      res.on('error', fail);
      res.on('data', part => { size += part.length; if (size > +length) fail(); else parts.push(part); });
      res.on('end', () => {
        try {
          if (size !== +length) throw bad();
          const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
          if (!exact(doc, ['station_id', 'device', 'captured_ms', 'heard', 'speech'])
            || doc.station_id !== station || doc.device !== STATIONS[station]) throw bad();
          agent.destroy();
          resolve({ ...doc, v: 1, source: 'voice_audit', openclaw_final: null });
        } catch { fail(); }
      });
    });
    req.on('error', fail);
    req.end();
  });
}

function validate(doc, now, station) {
  if (!exact(doc, ['v', 'station_id', 'device', 'captured_ms', 'source', 'heard', 'speech', 'openclaw_final'])
    || doc.v !== 1 || doc.station_id !== station || doc.device !== STATIONS[station] || doc.source !== 'voice_audit'
    || doc.openclaw_final !== null || !Number.isSafeInteger(doc.captured_ms)
    || doc.captured_ms < now - 10_000 || doc.captured_ms > now + 5_000) throw bad();
  for (const [name, cap] of [['heard', 300], ['speech', 1000]]) {
    if (!Array.isArray(doc[name]) || doc[name].length > 5) throw bad();
    for (const row of doc[name]) {
      if (!exact(row, ['ts_ms', 'text']) || !Number.isSafeInteger(row.ts_ms) || row.ts_ms < 1
        || row.ts_ms > doc.captured_ms || row.ts_ms < doc.captured_ms - 900_000
        || typeof row.text !== 'string' || !row.text.trim() || [...row.text].length > cap
        || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(row.text)) throw bad();
    }
  }
}

export function delivery({ transport, source, key, now = Date.now }) {
  let busy = false;
  return async station => {
    if (busy || !Number.isInteger(station) || !Object.hasOwn(STATIONS, station)) return false;
    busy = true;
    try {
      const selector = { 'x-dialogue-station': String(station) };
      const hello = JSON.parse(await transport('challenge', Buffer.alloc(0), selector, 200, 128));
      if (!exact(hello, ['challenge']) || typeof hello.challenge !== 'string'
        || hello.challenge.length !== 64 || !/^[0-9a-f]{64}$/.test(hello.challenge)) throw bad();
      const requested = now();
      const doc = await source(station);
      validate(doc, now(), station);
      if (doc.captured_ms < requested) throw bad();
      const body = Buffer.from(JSON.stringify(doc));
      if (body.length > LIMIT) throw bad();
      const signature = sign(null, Buffer.concat([DOMAIN, Buffer.from(`${hello.challenge}\n`), body]), key);
      await transport('snapshot', body, { ...selector, 'content-type': 'application/json',
        'x-dialogue-challenge': hello.challenge, 'x-dialogue-signature': signature.toString('hex') }, 204, 0);
      return true;
    } catch { return false; } // Never log upstream errors, bodies, headers or keys.
    finally { busy = false; }
  };
}

function readKey(path) {
  const keyPath = fixedPath(path);
  const dir = fs.lstatSync(dirname(keyPath));
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o777) !== 0o700) throw bad();
  const pem = regular(keyPath, true);
  let key;
  try { key = createPrivateKey(pem); } finally { pem.fill(0); }
  if (key.asymmetricKeyType !== 'ed25519') throw bad();
  return key;
}

export function start(configPath) {
  const config = JSON.parse(regular(configPath));
  if (config?.enabled !== true) return false;
  if (!exact(config, ['enabled', 'ca_file', 'private_key_file', 'projection_ca_file', 'projection_private_key_file'])
    || process.platform !== 'darwin' || !process.getuid()) throw bad();
  const key = readKey(config.private_key_file);
  const projectionKey = readKey(config.projection_private_key_file);
  const pub = k => createPublicKey(k).export({ type: 'spki', format: 'der' });
  if (pub(key).equals(pub(projectionKey))) throw bad();
  const send = delivery({ transport: coreTransport(regular(config.ca_file)),
    source: projectedSource(regular(config.projection_ca_file), projectionKey), key });
  const stations = Object.keys(STATIONS).map(Number);
  let running = false;
  const cycle = async () => {
    if (running) return;
    running = true;
    try { for (const id of stations) await send(id); }
    finally { running = false; }
  };
  void cycle();
  setInterval(() => { void cycle(); }, 12_000);
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { start(process.argv[2]); }
  catch { process.stderr.write('Dialogue sender: startup refused\n'); process.exitCode = 1; }
}
