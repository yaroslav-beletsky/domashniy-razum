import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";

process.env.AGENT_ADMIN_TOKEN = "fixture-station-admin-only";
const { adminRouter } = await import("../dist/routes/admin.js");
const { db } = await import("../dist/db.js");
const { _setYandexServiceDepsForTests } = await import("../dist/lanes/yandex-service.js");
const id = db.prepare("INSERT INTO stations(device,created_at,updated_at) VALUES (?,0,0)").run("192.168.88.27-5555").lastInsertRowid;

test("admin control: validates scope, confirms volume only by readback and never claims audio playback", async () => {
  const app = express();
  app.use(express.json());
  app.use("/admin", adminRouter);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/admin/stations`;
  const call = (body, { auth = true, target = id } = {}) => fetch(`${url}/${target}/local-control`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${process.env.AGENT_ADMIN_TOKEN}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let token = null;
  let received = [];
  let frames = [];
  _setYandexServiceDepsForTests({
    resolveStationByIp: async (ip) => ({ station: { ip }, token }),
    exchange: async (ip, auth, opts) => {
      assert.equal(ip, "192.168.88.27");
      assert.equal(auth, token);
      const sent = [opts.initial];
      for (const msg of frames) {
        if (opts.stopOn?.(msg)) break;
        const command = opts.onFrame?.(msg);
        if (command) sent.push(command);
      }
      received.push(...sent);
      return { sent, frames, ms: 1 };
    },
  });
  try {
    assert.equal((await call(undefined, { auth: false })).status, 401);
    assert.equal((await call({ action: "speech.test" }, { auth: false })).status, 401);
    assert.equal((await call({ action: "volume.set", value: 30 }, { target: 9999 })).status, 404);
    for (const body of [null, { action: "shell" }, { action: "speech.test", text: "override" }, { action: "volume.set", value: "30" }, { action: "volume.set", value: 31 }, { action: "volume.set", value: 30, target: "192.168.88.1" }]) {
      assert.equal((await call(body)).status, 400);
    }
    assert.deepEqual(await (await call()).json(), { reachable: false, volume: null });
    assert.equal((await call({ action: "speech.test" })).status, 502);
    assert.deepEqual(received, []);

    token = "fixture-token";
    frames = [{ status: "DENIED", state: { volume: 0.3 } }];
    assert.deepEqual(await (await call()).json(), { reachable: false, volume: null });
    assert.equal((await call({ action: "speech.test" })).status, 502);
    received = [];
    assert.equal((await call({ action: "volume.set", value: 40 })).status, 502);
    assert.deepEqual(received, [{ command: "ping" }]);
    received = [];
    frames = [{ status: "SUCCESS", state: { volume: 0.3 } }];
    assert.deepEqual(await (await call()).json(), { reachable: true, volume: 30 });
    assert.deepEqual(received, [{ command: "ping" }]);
    assert.equal((await call({ action: "volume.set", value: 40 })).status, 502);
    frames.push({ status: "SUCCESS", state: { volume: 0.4 } });
    assert.deepEqual(await (await call({ action: "volume.set", value: 40 })).json(), { ok: true, volume: 40 });
    received = [];
    const speech = await call({ action: "speech.test" });
    assert.equal(speech.status, 202);
    assert.deepEqual(await speech.json(), { ok: true, outcome: "unconfirmed" });
    assert.equal(received.filter((p) => p.command === "serverAction").length, 1);
  } finally {
    _setYandexServiceDepsForTests(null);
    server.close();
    await once(server, "close");
  }
});
