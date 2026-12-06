export const ORIGIN = 'https://192.168.88.207:4120';
export const PATH = '/v1/dialogue-projection';
export const LIMIT = 32_000;
export const STATIONS = Object.freeze({ 1: '192.168.88.48-5555', 2: '192.168.88.79-5555', 10: '192.168.88.27-5555' });
export const AUTH = ['x-projection-time', 'x-projection-nonce', 'x-projection-signature', 'x-dialogue-station'];

export function signedRequest(time, nonce, station) {
  return Buffer.from(`station-llm-projection-v2\n${ORIGIN}\nPOST\n${PATH}\n${time}\n${nonce}\n${station}\n${STATIONS[station]}\n`);
}
