import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { createPanelVoiceClient, voiceCapability } from "../src/panel-voice.mjs";

test("документ возможности: явное значение из панели, reason только по формату", () => {
  const doc = (data) => voiceCapability(10, data);
  assert.deepEqual(doc({ ok: true, voice_control: "unsupported", reason: "bridge_has_no_voice_control", installed: true }), {
    station: 10, voice_control: "unsupported", reason: "bridge_has_no_voice_control",
  });
  assert.deepEqual(doc({ ok: true, voice_control: "unsupported", reason: "a".repeat(64) }).reason, "a".repeat(64));
  for (const reason of ["a".repeat(65), "Bridge_Has", "1abc", "", 7, null, undefined]) {
    assert.deepEqual(doc({ ok: true, voice_control: "unsupported", reason }), { station: 10, voice_control: "unsupported", reason: null });
  }
  for (const data of [null, undefined, {}, { voice_control: "unsupported" }, { ok: "true", voice_control: "unsupported" },
    { ok: true, voice_control: "supported" }, { ok: true }, { ok: false, voice_control: "unsupported" }]) {
    assert.equal(doc(data), null);
  }
});

test("голос панели ходит только в Unix socket, POST соответствует контракту, таймаут не повторяется", async () => {
  const tmp = await mkdtemp(path.join(await realpath(os.tmpdir()), "pv."));
  const socketPath = path.join(tmp, "p.sock");
  const tokenPath = path.join(tmp, "token");
  const token = "fixture_voice_secret_is_not_a_credential";
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    requests.push([req.method, req.url, req.headers.authorization === `Bearer ${token}`, raw ? JSON.parse(raw) : null]);
    if (raw.includes("omazh")) return; // timeout
    res.writeHead(200).end('{"ok":true}');
  });
  try {
    await writeFile(tokenPath, token, { mode: 0o600 });
    const env = { HA_BRIDGE_PANEL_SOCKET: socketPath, HA_BRIDGE_PANEL_VOICE_TOKEN_FILE: tokenPath };
    assert.equal(loadConfig({ ...env, HA_BRIDGE_TOKEN: token }).panelVoice, null);
    assert.equal(loadConfig({ ...env, HA_BRIDGE_PANEL_SOCKET: "http://panel" }).panelVoice, null);
    server.listen(socketPath);
    await once(server, "listening");
    const panel = createPanelVoiceClient(loadConfig(env).panelVoice, { writeTimeout: 250 });
    const id = "192.168.88.27-5555";
    assert.equal((await panel(id)).status, 200);
    assert.equal((await panel(id, "jane")).status, 200);
    assert.equal((await panel(id, "oksana")).status, 200);
    assert.equal((await panel(id, "default")).status, 200);
    assert.equal((await panel(id, "inherit")).status, 200);
    assert.equal((await panel(id, "omazh")).status, 504);
    assert.equal((await panel("192.168.88.50-5555", "jane")).status, 400);
    assert.deepEqual(requests, [
      ["GET", `/api/stations/${id}/voice`, true, null],
      ["POST", `/api/stations/${id}/voice`, true, { voice: "jane" }],
      ["POST", `/api/stations/${id}/voice`, true, { voice: "oksana" }],
      ["POST", `/api/stations/${id}/voice`, true, { voice: "default" }],
      ["POST", `/api/stations/${id}/voice`, true, { scope: "inherit" }],
      ["POST", `/api/stations/${id}/voice`, true, { voice: "omazh" }],
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});
