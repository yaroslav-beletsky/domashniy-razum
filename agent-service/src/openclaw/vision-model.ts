import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';

export const isVisionAlias = (v: unknown): v is string => typeof v === 'string' && v.length <= 160 && v === v.trim() &&
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.:-]*)*$/.test(v);

// One LF-terminated JSON request and response per Unix connection. No retry.
export function visionModelReader(path: string) {
  if (!isAbsolute(path) || path.includes('\0') || Buffer.byteLength(path) >= 104) throw new Error('invalid vision socket path');
  return (signal: AbortSignal): Promise<string | null> => {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      const socket = createConnection({ path });
      let raw = '';
      const abort = () => done(null);
      const timer = setTimeout(abort, 300);
      function done(value: string | null) {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        socket.destroy();
        resolve(value);
      }
      signal.addEventListener('abort', abort, { once: true });
      socket.once('connect', () => socket.write('{"method":"station.vision-model.get","params":{}}\n'));
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        raw += chunk;
        if (Buffer.byteLength(raw) > 1024) done(null);
      });
      socket.once('end', () => {
        try {
          if (!raw.endsWith('\n') || raw.indexOf('\n') !== raw.length - 1) return done(null);
          const value = JSON.parse(raw);
          done(Object.keys(value).length === 1 && Object.hasOwn(value, 'modelRef') && isVisionAlias(value.modelRef) ? value.modelRef : null);
        } catch { done(null); }
      });
      socket.once('error', abort);
      socket.once('close', abort);
    });
  };
}
