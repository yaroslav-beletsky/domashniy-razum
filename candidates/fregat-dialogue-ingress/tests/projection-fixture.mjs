import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import { createPublicKey } from 'node:crypto';
import { createProjectionHandler } from '../../fregat-dialogue-push/out/bridge/src/projection-http.mjs';
import { STATIONS } from '../../fregat-dialogue-push/out/bridge/src/projection-protocol.mjs';

const [cert, tlsKey, pub] = process.argv.slice(2);
const inventory = Object.entries(STATIONS).map(([id, device]) => ({ id: +id, device }));
let first = true;
const route = createProjectionHandler({
  key: createPublicKey(fs.readFileSync(pub)), now: () => first ? (first = false, Date.now() - 4000) : Date.now(),
  inventory: async () => inventory,
  audit: async () => inventory.flatMap(({ id, device }) => ['voice.asr', 'voice.final'].map(event => ({
    id, station_id: id, ts: Date.now() - 100, event,
    meta: JSON.stringify({ station: device, text: `${event} ${id}`, route: 'lanes' }),
  }))),
});

https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(tlsKey), minVersion: 'TLSv1.2' }, (req, res) => {
  assert.equal(req.headers.host, '192.168.88.207:4120');
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.headers['content-length'], '0');
  return route(req, res);
}).listen(0, '127.0.0.1', function () { console.log(this.address().port); });
