import { createConnection, createServer } from 'node:net';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { once } from 'node:events';

const path = '/run/station-vision/model.sock';
const request = /^[ \t\r]*\{[ \t\r]*(?:"method"[ \t\r]*:[ \t\r]*"station\.vision-model\.get"[ \t\r]*,[ \t\r]*"params"[ \t\r]*:[ \t\r]*\{[ \t\r]*\}|"params"[ \t\r]*:[ \t\r]*\{[ \t\r]*\}[ \t\r]*,[ \t\r]*"method"[ \t\r]*:[ \t\r]*"station\.vision-model\.get")[ \t\r]*\}[ \t\r]*\n$/u;
const alias = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.:-]*)*$/u;
// Provisional lab authorization: Linux DAC on the private volume, not peer UID authentication.

async function statSocket() {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;

function isStale() {
  return new Promise(resolve => {
    const client = createConnection(path);
    const timer = setTimeout(() => finish(false), 300);
    function finish(stale) { clearTimeout(timer); client.destroy(); resolve(stale); }
    client.once('connect', () => finish(false));
    client.once('error', error => finish(error.code === 'ECONNREFUSED'));
  });
}

export default {
  id: 'station-vision-model',
  register(api) {
    let active;
    let serial = Promise.resolve();
    const enqueue = operation => {
      const result = serial.then(operation);
      serial = result.catch(() => {});
      return result;
    };
    async function stop() {
      if (!active) return;
      const { server, peers, identity } = active;
      active = undefined;
      for (const peer of peers) peer.destroy();
      // Node unlinks its Unix listener on close; never unlink a replacement.
      if (server.listening) await new Promise(resolve => server.close(resolve));
      const current = await statSocket();
      if (current?.isSocket() && same(identity, current)) await unlink(path);
      api.logger.info('station-vision-model: stop');
    }
    api.registerService({
      id: 'station-vision-model',
      start: () => enqueue(async () => {
        if (active?.server.listening && same(active.identity, await statSocket())) return;
        await stop();
        const uid = process.getuid();
        const stale = await statSocket();
        if (stale) {
          if (!stale.isSocket() || stale.uid !== uid || stale.gid !== 31040 || !await isStale() || !same(stale, await statSocket())) {
            api.logger.warn('station-vision-model: отказ');
            return;
          }
          await unlink(path);
        }
        const peers = new Set();
        let ready = false;
        const server = createServer(peer => {
          peer.on('error', () => peer.destroy());
          const reject = () => { api.logger.warn('station-vision-model: отказ'); peer.destroy(); };
          if (!ready || peers.size >= 32) return reject();
          peers.add(peer);
          const timer = setTimeout(reject, 300);
          peer.once('close', () => { clearTimeout(timer); peers.delete(peer); });
          let raw = Buffer.alloc(0);
          let answered = false;
          peer.on('data', chunk => {
            if (answered || raw.length + chunk.length > 1024) return reject();
            raw = Buffer.concat([raw, chunk]);
            const lf = raw.indexOf(10);
            if (lf < 0) return;
            if (lf !== raw.length - 1 || !request.test(raw.toString('utf8'))) return reject();
            answered = true;
            try {
              const model = api.runtime.config.current().agents?.entries?.vision?.model;
              const primary = model && typeof model === 'object' && !Array.isArray(model)
                && Reflect.ownKeys(model).length === 1 && Object.hasOwn(model, 'primary') ? model.primary : null;
              const modelRef = typeof primary === 'string' && primary.length <= 160 && alias.test(primary) && primary === primary.trim() ? primary : null;
              peer.end(`${JSON.stringify({ modelRef })}\n`);
            } catch { reject(); }
          });
        });
        active = { server, peers };
        server.on('error', () => { ready = false; });
        try {
          const listening = once(server, 'listening');
          server.listen(path);
          await listening;
          active.identity = await statSocket();
          if (!active.identity?.isSocket() || active.identity.uid !== uid || active.identity.gid !== 31040) throw new Error('station vision socket ownership');
          await chmod(path, 0o660);
          ready = true;
          api.logger.info('station-vision-model: start');
        } catch { await stop(); throw new Error('station vision socket start failed'); }
      }),
      stop: () => enqueue(stop),
    });
  },
};
