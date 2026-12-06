import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { agentBaseUrl, allowedHostName, auditLimit, stationId } from "../src/allow.mjs";
import { createApp } from "../src/app.mjs";
import { createAgentClient } from "../src/agent-client.mjs";
import { configProblems, loadConfig } from "../src/config.mjs";
import { createRegistry } from "../src/registry.mjs";
import { linkState } from "../src/presence.mjs";
import { clientFrom, createFixtureAgent } from "./fixture-agent.mjs";

const TOKEN = "ha-bridge-test-token-value";
const NOW = 1_800_000_000_000;

function appOf(fixture, extra = {}) {
  return createApp({
    bridgeId: "station-llm-test",
    haToken: TOKEN,
    writesEnabled: true,
    subnet: "192.168.88",
    agent: clientFrom(fixture),
    registry: createRegistry(),
    now: () => NOW,
    ...extra,
  });
}

function call(handler, method, path, { token = TOKEN, body } = {}) {
  const logs = [];
  const original = console.log;
  console.log = (line) => logs.push(line);
  return new Promise((resolve, reject) => {
    const req = {
      method,
      url: path,
      headers: { authorization: `Bearer ${token}` },
      on(event, fn) {
        if (event === "data" && body !== undefined) fn(Buffer.from(JSON.stringify(body)));
        if (event === "end") fn();
        return req;
      },
    };
    const res = {
      status: 0,
      body: "",
      writeHead(status) { this.status = status; },
      end(payload) {
        console.log = original;
        this.body = payload;
        resolve({ status: this.status, json: JSON.parse(payload), logs, raw: payload });
      },
    };
    Promise.resolve(handler(req, res)).catch((err) => {
      console.log = original;
      reject(err);
    });
  });
}

test("описание моста: версия, операции, громкость и тест объявлены недоступными", async () => {
  const res = await call(appOf(createFixtureAgent()), "GET", "/v1");
  assert.equal(res.status, 200);
  assert.equal(res.json.bridge_id, "station-llm-test");
  assert.equal(res.json.api_version, "1");
  const volume = res.json.operations.find((op) => op.name === "set_volume");
  const speech = res.json.operations.find((op) => op.name === "speech_test");
  assert.equal(volume.available, false);
  assert.equal(speech.available, false);
  assert.match(volume.reason, /не подтверждает/);
});

test("голос: три независимые привязки, каталог, наследование и штатный режим", async () => {
  const devices = { 1: "192.168.88.48-5555", 2: "192.168.88.79-5555", 10: "192.168.88.27-5555" };
  const overrides = new Map([[devices[1], "ermil"], [devices[2], ""], [devices[10], null]]);
  const upstream = [];
  const app = appOf(createFixtureAgent(), {
    writesEnabled: false, scopes: ["voice.read", "voice.set"],
    panelVoice: async (id, option) => {
      upstream.push([id, option]);
      if (option !== undefined) overrides.set(id, option === "inherit" ? null : option === "default" ? "" : option);
      const override = overrides.get(id);
      const defaultVoice = "oksana";
      return { status: 200, data: { ok: true, installed: true, override, voice: override === null ? defaultVoice : override || null, defaultVoice } };
    },
  });
  const describe = await call(app, "GET", "/v1");
  assert.deepEqual(describe.json.voice_stations, [1, 2, 10]);
  assert.ok((await call(app, "GET", "/v1/catalog")).json.voices.some(({ id }) => id === "jane@good"));
  const read = async (id) => (await call(app, "GET", `/v1/stations/${id}/voice`)).json;
  assert.deepEqual(await read(1), { station: 1, option: "ermil", voice: "ermil" });
  assert.deepEqual(await read(2), { station: 2, option: "default", voice: "default" });
  assert.deepEqual(await read(10), { station: 10, option: "inherit", voice: "oksana" });
  const set = (id, voice) => call(app, "POST", `/v1/stations/${id}/voice`, { body: { voice } });
  assert.deepEqual((await set(10, "jane@good")).json, { station: 10, option: "jane@good", voice: "jane@good" });
  assert.deepEqual(upstream, [[devices[1], undefined], [devices[2], undefined], [devices[10], undefined], [devices[10], "jane@good"]]);
  assert.equal((await read(1)).option, "ermil");
  assert.equal((await read(2)).option, "default");
  assert.equal((await set(10, "inherit")).json.option, "inherit");
  assert.deepEqual((await set(10, "oksana")).json, { station: 10, option: "oksana", voice: "oksana" });
  assert.deepEqual(await read(10), { station: 10, option: "oksana", voice: "oksana" });
  assert.equal(overrides.get(devices[10]), "oksana");
  assert.equal(overrides.get(devices[2]), "");
  assert.deepEqual((await set(10, "default")).json, { station: 10, option: "default", voice: "default" });
  assert.deepEqual(await read(10), { station: 10, option: "default", voice: "default" });
});

test("голос: нет доступа без scope, при подмене id/адреса или неоднозначном реестре", async () => {
  const fixture = createFixtureAgent();
  let upstream = 0;
  const panelVoice = async () => { upstream++; return { status: 500 }; };
  const p = "/v1/stations/10/voice";
  const input = { body: { voice: "jane" } };
  const app = appOf(fixture, { panelVoice, scopes: ["voice.read", "voice.set"] });
  assert.equal((await call(appOf(fixture), "GET", p)).status, 403);
  assert.equal((await call(appOf(fixture, { panelVoice, scopes: ["voice.read"] }), "POST", p, input)).status, 403);
  assert.equal((await call(app, "POST", p, { ...input, token: "wrong" })).status, 401);
  assert.equal((await call(app, "POST", p, { body: { voice: "jane", panel_id: "192.168.88.79-5555" } })).status, 400);
  assert.equal((await call(app, "POST", p, { body: { voice: "no-such-voice" } })).status, 400);
  assert.equal((await call(app, "POST", "/v1/stations/3/voice", input)).status, 404);
  assert.equal((await call(app, "GET", p + "?q=1")).status, 400);
  fixture.stations.push({ id: 11, device: "192.168.88.27:5555" });
  assert.equal((await call(app, "POST", p, input)).status, 409);
  fixture.stations.pop();
  fixture.stations.find((s) => s.id === 10).device = "192.168.88.79-5555";
  assert.equal((await call(app, "POST", p, input)).status, 409);
  assert.equal(upstream, 0);
});

test("голос: отказ записи и неподтверждённое применение различаются", async () => {
  const app = appOf(createFixtureAgent(), { scopes: ["voice.read", "voice.set"], panelVoice: async () => response });
  let response = { status: 502, data: { ok: false, code: "voice_write_rejected" } };
  const rejected = await call(app, "POST", "/v1/stations/10/voice", { body: { voice: "jane" } });
  assert.equal(rejected.status, 502);
  assert.equal(rejected.json.error.type, "voice_write_rejected");
  response = { status: 409, data: { ok: false, code: "voice_unconfirmed" } };
  const unconfirmed = await call(app, "POST", "/v1/stations/10/voice", { body: { voice: "jane" } });
  assert.equal(unconfirmed.status, 409);
  assert.equal(unconfirmed.json.error.type, "voice_unconfirmed");
});

test("голос: заявленная возможность — документ без варианта, запись отклоняется до колонки", async () => {
  const devices = { 1: "192.168.88.48-5555", 2: "192.168.88.79-5555", 10: "192.168.88.27-5555" };
  const overrides = new Map([[devices[10], "jane"]]);
  const calls = [];
  const app = appOf(createFixtureAgent(), {
    writesEnabled: false, scopes: ["voice.read", "voice.set"],
    // Панель с флагом реестра для станции 10: чтение — документ возможности, запись — 409 с точным code.
    panelVoice: async (id, option) => {
      calls.push([id, option]);
      if (id === devices[10]) {
        return option === undefined
          ? { status: 200, data: { ok: true, voice_control: "unsupported", reason: "bridge_has_no_voice_control" } }
          : { status: 409, data: { ok: false, code: "voice_control_unsupported", error: "private panel text" } };
      }
      const override = overrides.get(id) ?? null;
      return { status: 200, data: { ok: true, installed: true, override, voice: override ?? "oksana", defaultVoice: "oksana" } };
    },
  });
  assert.deepEqual((await call(app, "GET", "/v1")).json.voice_stations, [1, 2, 10]); // станция остаётся голосовой целью
  assert.deepEqual((await call(app, "GET", "/v1/stations/10/voice")).json, {
    station: 10, voice_control: "unsupported", reason: "bridge_has_no_voice_control",
  });
  for (const voice of ["jane", "inherit", "default"]) {
    const r = await call(app, "POST", "/v1/stations/10/voice", { body: { voice } });
    assert.equal(r.status, 409);
    assert.deepEqual(r.json, { error: { type: "voice_control_unsupported", message: "смена голоса не поддерживается на этой колонке" } });
    assert.doesNotMatch(r.raw, /private panel text/);
  }
  // Кабинет и Детская — обычный голос, как прежде
  assert.deepEqual((await call(app, "GET", "/v1/stations/1/voice")).json, { station: 1, option: "inherit", voice: "oksana" });
  assert.deepEqual((await call(app, "GET", "/v1/stations/2/voice")).json, { station: 2, option: "inherit", voice: "oksana" });
  assert.deepEqual(calls, [
    [devices[10], undefined], [devices[10], "jane"], [devices[10], "inherit"], [devices[10], "default"],
    [devices[1], undefined], [devices[2], undefined],
  ]);
  assert.equal(overrides.get(devices[10]), "jane"); // панель отказала до записи
});

test("голос: возможность — только документ из 200 на чтение; иначе голос не прочитался", async () => {
  const capability = { ok: true, voice_control: "unsupported", reason: "bridge_has_no_voice_control" };
  let response;
  const app = appOf(createFixtureAgent(), { scopes: ["voice.read", "voice.set"], panelVoice: async () => response });
  const read = () => call(app, "GET", "/v1/stations/10/voice");
  for (const [result, status, type] of [
    [{ status: 502, data: capability }, 502, "upstream"], // не 200 — даже с полями возможности в теле
    [{ status: 404, data: capability }, 404, "upstream"],
    [{ status: 504, data: capability }, 504, "upstream"],
    [{ status: 409, data: { ok: false, code: "voice_control_unsupported" } }, 409, "upstream"], // чтение так не отклоняется
    [{ status: 502, data: { ok: false, code: "voice_read_failed" } }, 502, "voice_read_failed"],
    [{ status: 500 }, 502, "upstream"], // панель остановлена
  ]) {
    response = result;
    const r = await read();
    assert.equal(r.status, status);
    assert.equal(r.json.error.type, type);
    assert.equal("voice_control" in r.json, false);
  }
  for (const data of [
    { voice_control: "unsupported", reason: "bridge_has_no_voice_control" }, // без ok
    { ok: "true", voice_control: "unsupported" },
    { ok: true, voice_control: "supported" },
    { ok: false, voice_control: "unsupported" },
  ]) {
    response = { status: 200, data };
    const r = await read();
    assert.equal(r.status, 502);
    assert.equal(r.json.error.type, "unconfirmed");
  }
  response = { status: 200, data: capability };
  const write = await call(app, "POST", "/v1/stations/10/voice", { body: { voice: "jane" } });
  assert.equal(write.status, 502); // документ возможности в ответ на запись — не успех
  assert.equal(write.json.error.type, "unconfirmed");
  for (const [data, reason] of [
    [{ ...capability, reason: "Не код" }, null], // вне формата — null, это не ошибка
    [{ ok: true, voice_control: "unsupported" }, null],
    [{ ...capability, installed: true, override: "jane", voice: "jane" }, "bridge_has_no_voice_control"], // лишние поля не попадают
  ]) {
    response = { status: 200, data };
    assert.deepEqual((await read()).json, { station: 10, voice_control: "unsupported", reason });
  }
});

test("лимит ожидания: запись, подтверждение, сброс к умолчанию и отказ чужому id", async () => {
  const fixture = createFixtureAgent();
  const app = appOf(fixture, { writesEnabled: false, scopes: ["voice.read", "voice.set"] });
  const read = (id) => call(app, "GET", `/v1/stations/${id}/voice-budget`);
  assert.equal((await read(10)).json.effective_s, 12);
  assert.equal((await read(10)).json.override_s, null);
  const set = (id, override_s) => call(app, "PATCH", `/v1/stations/${id}/voice-budget`, { body: { override_s } });
  assert.deepEqual((await set(10, 15)).json, { station_id: 10, default_s: 12, override_s: 15, effective_s: 15, min_s: 8, max_s: 24, step_s: 1 });
  assert.equal((await read(1)).json.override_s, null);
  assert.equal((await set(10, null)).json.override_s, null);
  assert.equal((await set(10, 7)).status, 400);
  assert.equal((await set(3, 15)).status, 404);
  fixture.stations.find((s) => s.id === 10).device = "192.168.88.50-5555";
  assert.equal((await set(10, 15)).status, 409);
  assert.equal((await call(appOf(fixture, { scopes: ["voice.read"] }), "PATCH", "/v1/stations/10/voice-budget", { body: { override_s: 15 } })).status, 403);
});

test("голос: pending, неподтверждённое значение и таймаут не означают успех", async () => {
  let response;
  const app = appOf(createFixtureAgent(), { scopes: ["voice.read", "voice.set"], panelVoice: async () => response });
  const p = "/v1/stations/10/voice";
  for (const [result, status] of [
    [{ status: 200, data: { ok: true, installed: false, pending: true, override: "jane", voice: null } }, 502],
    [{ status: 200, data: { ok: true, installed: true, override: "jane", voice: "ermil" } }, 502],
    [{ status: 504, data: { error: "private fixture message" } }, 504],
  ]) {
    response = result;
    const r = await call(app, "POST", p, { body: { voice: "jane" } });
    assert.equal(r.status, status);
    assert.doesNotMatch(r.raw, /private fixture message/);
  }
  response = { status: 200, data: { ok: true, installed: true, override: "jane", voice: "ermil" } };
  assert.deepEqual((await call(app, "GET", p)).json, { station: 10, option: null, voice: "ermil" });
});

test("список станций 1, 2 и 10 без дубля, модель от агента, голос unknown", async () => {
  const fixture = createFixtureAgent({ now: () => NOW - 60_000 });
  fixture.pushAudit(10, "voice.final");
  fixture.pushAudit(10, "admin.station.patch");
  const res = await call(appOf(fixture), "GET", "/v1/stations");
  assert.equal(res.status, 200);
  assert.equal(res.json.available, true);
  const ids = res.json.stations.map((s) => s.id);
  assert.deepEqual(ids, [1, 2, 10]);
  assert.equal(new Set(ids).size, 3);
  const living = res.json.stations.find((s) => s.id === 10);
  assert.equal(living.name, "Гостинная");
  assert.equal(living.address, "192.168.88.27");
  assert.deepEqual(living.agent, { id: 1, slug: "home" });
  assert.equal(living.model.value, "litellm/home");
  assert.equal(living.model.source, "agent");
  assert.equal(living.voice.source, "unknown");
  assert.equal(living.link, "observed");
  assert.equal(living.last_activity.source, "audit");
  assert.equal(living.last_activity.event, "voice.final");
  const quiet = res.json.stations.find((s) => s.id === 1);
  assert.equal(quiet.link, "unknown");
});

test("повторная регистрация 192.168.88.27 возвращает id 10 и не создаёт вторую", async () => {
  const fixture = createFixtureAgent();
  const handler = appOf(fixture);
  const first = await call(handler, "POST", "/v1/stations", { body: { name: "Гостинная", address: "192.168.88.27" } });
  assert.equal(first.status, 200);
  assert.equal(first.json.created, false);
  assert.equal(first.json.station.id, 10);
  const again = await call(handler, "POST", "/v1/stations", { body: { name: "Другое", address: "192.168.88.27:5555" } });
  assert.equal(again.json.station.id, 10);
  assert.equal(fixture.stations.filter((s) => s.device === "192.168.88.27-5555").length, 1);
});

test("новый адрес в /24 регистрируется один раз, повтор возвращает ту же запись", async () => {
  const fixture = createFixtureAgent();
  const handler = appOf(fixture);
  const created = await call(handler, "POST", "/v1/stations", { body: { name: "Кухня", address: "192.168.88.40" } });
  assert.equal(created.status, 201);
  assert.equal(created.json.station.device, "192.168.88.40-5555");
  const again = await call(handler, "POST", "/v1/stations", { body: { name: "Кухня", address: "192.168.88.40-5555" } });
  assert.equal(again.status, 200);
  assert.equal(again.json.created, false);
  assert.equal(again.json.station.id, created.json.station.id);
  assert.equal(fixture.stations.filter((s) => s.device.startsWith("192.168.88.40")).length, 1);
});

test("адрес вне /24, DNS, сеть и broadcast отклоняются", async () => {
  const handler = appOf(createFixtureAgent());
  for (const address of ["10.0.0.5", "192.168.88.27.example", "station.home", "192.168.88.0", "192.168.88.255", "192.168.88.27:9"]) {
    const res = await call(handler, "POST", "/v1/stations", { body: { name: "Чужая", address } });
    assert.equal(res.status, 400, address);
  }
});

test("мост недоступен: available false и пустой список, не «колонки выключены»", async () => {
  const res = await call(appOf(createFixtureAgent({ fail: true })), "GET", "/v1/stations");
  assert.equal(res.status, 200);
  assert.equal(res.json.available, false);
  assert.deepEqual(res.json.stations, []);
  assert.equal(res.json.error, "мост недоступен");
});

test("неверный токен — 401 без тела токена", async () => {
  const res = await call(appOf(createFixtureAgent()), "GET", "/v1/stations", { token: "wrong-token-value!!" });
  assert.equal(res.status, 401);
  assert.match(res.json.error.message, /неверный токен/);
  assert.equal(JSON.stringify(res.json).includes("wrong-token"), false);
  assert.equal(res.logs.join("\n").includes("wrong-token"), false);
});

test("журнал станции — имена событий без meta и секретов", async () => {
  const fixture = createFixtureAgent({ now: () => NOW - 1000 });
  fixture.pushAudit(10, "voice.final");
  fixture.pushAudit(10, "admin.station.key");
  fixture.audit[0].meta = '{"text":"секрет фразы","token":"sk-station-hidden"}';
  const res = await call(appOf(fixture), "GET", "/v1/stations");
  const living = res.json.stations.find((s) => s.id === 10);
  assert.deepEqual(living.journal, [{ event: "voice.final", at: new Date(NOW - 1000).toISOString() }]);
  assert.equal(res.raw.includes("секрет фразы"), false);
  assert.equal(res.raw.includes("sk-station-hidden"), false);
  assert.equal(res.raw.includes("meta"), false);
});

test("секрет станции и admin-событие не становятся активностью и не попадают в ответ", async () => {
  const fixture = createFixtureAgent({ now: () => NOW - 1000 });
  fixture.stations[0].key_hash = "sk-station-192.168.88.48-5555-secretvalue";
  fixture.pushAudit(1, "admin.station.key");
  const res = await call(appOf(fixture), "GET", "/v1/stations");
  assert.equal(res.json.stations.find((s) => s.id === 1).link, "unknown");
  assert.equal(res.raw.includes("sk-station"), false);
  assert.equal(res.raw.includes("key_hash"), false);
  assert.equal(res.raw.includes("secretvalue"), false);
});

test("перезагрузка и рестарт моста проходят при выключенной записи и не принимают чужое действие", async () => {
  const fixture = createFixtureAgent();
  const calls = [];
  const agent = clientFrom(fixture);
  agent.reboot = async (id) => { calls.push(["reboot", id]); return { ok: true, status: 200, data: { ok: true } }; };
  agent.restartBridge = async (id) => { calls.push(["restart", id]); return { ok: true, status: 200, data: { ok: true } }; };
  const handler = appOf(fixture, { writesEnabled: false, agent });
  const reboot = await call(handler, "POST", "/v1/stations/10/reboot", { body: { cmd: "rm -rf /" } });
  assert.equal(reboot.status, 200);
  assert.equal(reboot.json.action, "reboot");
  const restart = await call(handler, "POST", "/v1/stations/10/restart-bridge", { body: {} });
  assert.equal(restart.status, 200);
  assert.equal(restart.json.action, "restart-bridge");
  assert.deepEqual(calls, [["reboot", 10], ["restart", 10]]);
  const denied = await call(handler, "POST", "/v1/stations", { body: { name: "Кухня", address: "192.168.88.41" } });
  assert.equal(denied.status, 403);
  const odd = await call(handler, "POST", "/v1/stations/10/shell", { body: { cmd: "id" } });
  assert.equal(odd.status, 403);
});

test("запись выключена — регистрация запрещена, чтение живо", async () => {
  const handler = appOf(createFixtureAgent(), { writesEnabled: false });
  const denied = await call(handler, "POST", "/v1/stations", { body: { name: "Кухня", address: "192.168.88.41" } });
  assert.equal(denied.status, 403);
  const read = await call(handler, "GET", "/v1/stations");
  assert.equal(read.json.stations.length, 3);
});

test("громкость и тест озвучки сейчас unsupported и не сообщают ложный успех", async () => {
  const handler = appOf(createFixtureAgent());
  const volume = await call(handler, "POST", "/v1/stations/10/volume", { body: { level: 40 } });
  assert.equal(volume.status, 501);
  assert.equal(volume.json.outcome, "unsupported");
  assert.equal(volume.json.outcome === "sent_unconfirmed", false);
  const speech = await call(handler, "POST", "/v1/stations/10/speech-test", { body: { text: "привет", host: "10.0.0.1" } });
  assert.equal(speech.status, 501);
  assert.equal(speech.json.outcome, "unsupported");
  const bare = await call(handler, "POST", "/v1/stations/10/speech-test", { body: {} });
  assert.equal(bare.json.outcome, "unsupported");
});

test("при выключенной записи ни один POST не доходит до агента", async () => {
  const fixture = createFixtureAgent();
  let posts = 0;
  const agent = clientFrom(fixture);
  const createStation = agent.createStation;
  agent.createStation = async (...args) => { posts += 1; return createStation(...args); };
  const handler = createApp({
    bridgeId: "station-llm-test",
    haToken: TOKEN,
    writesEnabled: false,
    subnet: "192.168.88",
    agent,
    registry: createRegistry(),
    now: () => NOW,
  });
  for (const [path, body] of [
    ["/v1/stations", { name: "Кухня", address: "192.168.88.41" }],
    ["/v1/stations/10/alfred-mode", { alfred_mode: "live" }],
    ["/v1/stations/10/brain", { brain: "legacy" }],
    ["/v1/stations/10/agent", { agent_id: 1 }],
    ["/v1/stations/10/volume", { level: 40 }],
    ["/v1/stations/10/speech-test", {}],
  ]) {
    const res = await call(handler, "POST", path, { body });
    assert.equal(res.status, 403, path);
  }
  assert.equal(posts, 0);
  assert.equal(fixture.stations.length, 3);
});

test("двадцать параллельных POST на один новый адрес дают одну запись", async () => {
  const fixture = createFixtureAgent();
  const handler = appOf(fixture);
  const results = await Promise.all(Array.from({ length: 24 }, () => (
    call(handler, "POST", "/v1/stations", { body: { name: "Кухня", address: "192.168.88.41" } })
  )));
  const ids = new Set(results.map((res) => res.json.station.id));
  assert.equal(ids.size, 1);
  assert.equal(results.filter((res) => res.json.created).length, 1);
  assert.equal(fixture.stations.filter((row) => row.device === "192.168.88.41-5555").length, 1);
});

function handlerOn(agent) {
  return createApp({
    bridgeId: "station-llm-test",
    haToken: TOKEN,
    writesEnabled: true,
    subnet: "192.168.88",
    agent,
    registry: createRegistry(),
    now: () => NOW,
  });
}

test("409 перечитывает список и возвращает ту же запись", async () => {
  const fixture = createFixtureAgent({ conflict: true, duplicateStatus: 409 });
  const created = { id: 11, device: "192.168.88.41-5555", name: "Кухня", agent_id: null };
  let loads = 0;
  const agent = clientFrom(fixture);
  agent.stations = async () => {
    loads += 1;
    if (loads > 1) fixture.stations.push(created);
    return { ok: true, status: 200, data: fixture.stations.map((row) => ({ ...row })) };
  };
  const res = await call(handlerOn(agent), "POST", "/v1/stations", { body: { name: "Кухня", address: "192.168.88.41" } });
  assert.equal(res.status, 200);
  assert.equal(res.json.created, false);
  assert.equal(res.json.station.id, 11);
});

test("400 как у живого UNIQUE сходится к уже существующей строке", async () => {
  const fixture = createFixtureAgent({ conflict: true, duplicateStatus: 400 });
  assert.equal((await fixture.createStation("192.168.88.41-5555", "Кухня")).status, 400);
  const agent = clientFrom(fixture);
  let loads = 0;
  agent.stations = async () => {
    loads += 1;
    if (loads > 1 && !fixture.stations.some((row) => row.device === "192.168.88.41-5555")) {
      fixture.stations.push({ id: 11, device: "192.168.88.41-5555", name: "Кухня", agent_id: null });
    }
    return { ok: true, status: 200, data: fixture.stations.map((row) => ({ ...row })) };
  };
  const res = await call(handlerOn(agent), "POST", "/v1/stations", { body: { name: "Кухня", address: "192.168.88.41" } });
  assert.equal(res.status, 200);
  assert.equal(res.json.created, false);
  assert.equal(res.json.station.id, 11);
  assert.equal(res.raw.includes("UNIQUE"), false);
  assert.equal(res.raw.includes("sk-"), false);
  const again = await call(handlerOn(agent), "POST", "/v1/stations", { body: { name: "Кухня", address: "192.168.88.41" } });
  assert.equal(again.json.station.id, 11);
  assert.equal(again.json.created, false);
});

test("сырой 400 UNIQUE от фикстуры сходится к строке и не отдаёт текст агента", async () => {
  const fixture = createFixtureAgent();
  const device = "192.168.88.41-5555";
  const seen = [];
  let posts = 0;
  const handler = createApp({
    bridgeId: "station-llm-test",
    haToken: TOKEN,
    writesEnabled: true,
    subnet: "192.168.88",
    agent: createAgentClient({
      baseUrl: "http://agent-service:4100",
      token: "agent-admin-token-value",
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        seen.push(`${init.method} ${path}`);
        if (init.method === "POST" && path === "/admin/stations") {
          posts += 1;
          return {
            ok: false,
            status: 400,
            async text() {
              return JSON.stringify({ error: "UNIQUE constraint failed: stations.device sk-do-not-leak" });
            },
          };
        }
        if (init.method === "GET" && path === "/admin/stations") {
          const rows = posts > 0
            ? [...fixture.stations, { id: 11, device, name: "Кухня", agent_id: null }]
            : fixture.stations;
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify(rows);
            },
          };
        }
        return { ok: false, status: 404, async text() { return "{}"; } };
      },
    }),
    registry: createRegistry(),
    now: () => NOW,
  });
  const res = await call(handler, "POST", "/v1/stations", { body: { name: "Кухня", address: "192.168.88.41" } });
  assert.equal(res.status, 200);
  assert.equal(res.json.created, false);
  assert.equal(res.json.station.id, 11);
  assert.equal(res.raw.includes("UNIQUE"), false);
  assert.equal(res.raw.includes("sk-"), false);
  assert.deepEqual(seen, ["GET /admin/stations", "POST /admin/stations", "GET /admin/stations"]);
});

test("400 без строки в списке возвращается вызывающему как 400 без текста агента", async () => {
  const fixture = createFixtureAgent({ conflict: true, duplicateStatus: 400 });
  const agent = clientFrom(fixture);
  const res = await call(handlerOn(agent), "POST", "/v1/stations", { body: { name: "Кухня", address: "192.168.88.41" } });
  assert.equal(res.status, 400);
  assert.equal(res.json.station, undefined);
  assert.equal(res.raw.includes("UNIQUE"), false);
  assert.equal(res.raw.includes("sk-"), false);
  assert.match(res.json.error.message, /не зарегистрировал/);
});

test("гонка с 400 сходится к одной записи", async () => {
  const fixture = createFixtureAgent();
  let calls = 0;
  const real = fixture.createStation.bind(fixture);
  fixture.createStation = async (device, name) => {
    calls += 1;
    if (calls > 1) return { ok: false, status: 400, error: "agent_conflict", leak: "UNIQUE constraint failed sk-race" };
    return real(device, name);
  };
  const handler = appOf(fixture);
  const results = await Promise.all(Array.from({ length: 24 }, () => (
    call(handler, "POST", "/v1/stations", { body: { name: "Кухня", address: "192.168.88.42" } })
  )));
  assert.equal(results.every((res) => res.status === 200 || res.status === 201), true);
  const ids = new Set(results.map((res) => res.json.station.id));
  assert.equal(ids.size, 1);
  assert.equal(fixture.stations.filter((row) => row.device === "192.168.88.42-5555").length, 1);
  assert.equal(results.some((res) => res.raw.includes("sk-race")), false);
});

test("промпт агента и sk- не попадают в снимок и каталог", async () => {
  const fixture = createFixtureAgent();
  fixture.agents[0].model = "sk-station-hidden-model";
  const stations = await call(appOf(fixture), "GET", "/v1/stations");
  const catalog = await call(appOf(fixture), "GET", "/v1/catalog");
  const blob = `${stations.raw}\n${catalog.raw}`;
  assert.equal(blob.includes("system_prompt"), false);
  assert.equal(blob.includes("секретный промпт"), false);
  assert.equal(blob.includes("sk-"), false);
  assert.equal(stations.json.stations[0].model.value, null);
});

test("нецелый id станции не уходит в путь агента", async () => {
  const seen = [];
  const client = createAgentClient({
    baseUrl: "http://agent-service:4100",
    token: "agent-admin-token-value",
    fetchImpl: async (url) => {
      seen.push(String(url));
      return { ok: true, status: 200, async text() { return "{}"; } };
    },
  });
  const bad = await client.updateConfig("10/config", 1, { brain: "legacy" });
  const huge = await client.updateConfig(2_147_483_648, 1, { brain: "legacy" });
  const limit = await client.audit(1.5);
  assert.equal(bad.error, "bad_id");
  assert.equal(huge.error, "bad_id");
  assert.equal(limit.error, "bad_limit");
  assert.deepEqual(seen, []);
  assert.equal(stationId("01"), null);
  assert.equal(auditLimit(Number("20.5")), null);
  assert.equal(auditLimit(20), 20);
});

test("адрес агента только http agent-service без пути", () => {
  assert.equal(agentBaseUrl("http://agent-service:4100"), "http://agent-service:4100");
  assert.equal(agentBaseUrl("http://169.254.169.254/latest"), null);
  assert.equal(agentBaseUrl("http://agent-service:4100/admin"), null);
  assert.equal(agentBaseUrl("https://agent-service:4100"), null);
  assert.equal(agentBaseUrl("http://user:pass@agent-service:4100"), null);
  assert.equal(agentBaseUrl("http://evil.example:4100", ["agent-service"]), null);
  assert.equal(agentBaseUrl("http://fixture:4100", ["fixture"]), "http://fixture:4100");
  assert.equal(agentBaseUrl("http://192.168.88.207:4100", ["192.168.88.207"]), null);
  assert.equal(agentBaseUrl("http://10.0.0.5:4100", ["10.0.0.5"]), null);
  assert.equal(allowedHostName("192.168.88.207"), null);
  assert.equal(allowedHostName("agent.home"), "agent.home");
  assert.equal(allowedHostName("-bad"), null);
});

test("сравнение токена идёт через HMAC и timingSafeEqual", () => {
  const source = new URL("../src/app.mjs", import.meta.url);
  return import("node:fs").then((fs) => {
    const text = fs.readFileSync(source, "utf8");
    assert.match(text, /timingSafeEqual/);
    assert.match(text, /createHmac\("sha256"/);
    const key = crypto.createHash("sha256").update("ha-bridge-auth").digest();
    const left = crypto.createHmac("sha256", key).update(TOKEN).digest();
    const right = crypto.createHmac("sha256", key).update(TOKEN).digest();
    assert.equal(crypto.timingSafeEqual(left, right), true);
  });
});

test("конфиг отвергает чужой URL агента и не обещает HTTP без сертификата", () => {
  const bad = loadConfig({
    HA_BRIDGE_TOKEN: TOKEN,
    AGENT_ADMIN_TOKEN: "agent-admin-token-value",
    AGENT_BASE_URL: "http://127.0.0.1:4100",
    HA_BRIDGE_TLS_CERT: "/tmp/bridge.crt",
    HA_BRIDGE_TLS_KEY: "/tmp/bridge.key",
    HA_BRIDGE_REQUIRE_TLS: "0",
  });
  assert.equal(bad.agentBaseUrl, null);
  assert.equal(bad.requireTls, undefined);
  assert.ok(configProblems(bad).includes("AGENT_BASE_URL"));
  const open = loadConfig({
    HA_BRIDGE_TOKEN: TOKEN,
    AGENT_ADMIN_TOKEN: "agent-admin-token-value",
    AGENT_BASE_URL: "http://agent-service:4100",
  });
  assert.ok(configProblems(open).includes("HA_BRIDGE_TLS_CERT"));
});

test("каталог без ключей: агент home, режимы, голоса", async () => {
  const res = await call(appOf(createFixtureAgent()), "GET", "/v1/catalog");
  assert.equal(res.json.agents[0].slug, "home");
  assert.equal(res.json.agents[0].key, undefined);
  assert.ok(res.json.alfred_modes.some((m) => m.id === "live"));
  assert.ok(res.json.voices.some((v) => v.id === "ermil"));
  assert.equal(res.raw.includes("sk-"), false);
});

test("версионные режимы доступны с правами при HA_BRIDGE_WRITES=0", async () => {
  const fixture = createFixtureAgent();
  const handler = appOf(fixture, { writesEnabled: false, scopes: ["settings.read", "alfred.set", "brain.set"] });
  const settings = await call(handler, "GET", "/v1/stations/2/settings");
  assert.equal(settings.json.config_version, 1);
  assert.deepEqual(settings.json.options.alfred_mode, ["off", "shadow", "live"]);
  const mode = await call(handler, "POST", "/v1/stations/2/alfred-mode", { body: { alfred_mode: "off", base_version: 1 } });
  assert.equal(mode.status, 200);
  assert.equal(mode.json.config_version, 2);
  const brain = await call(handler, "POST", "/v1/stations/2/brain", { body: { brain: "nope", base_version: 2 } });
  assert.equal(brain.status, 400);
  const conflict = await call(handler, "POST", "/v1/stations/2/brain", { body: { brain: "openclaw", base_version: 1 } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.type, "version_conflict");
  assert.equal(fixture.stations.find((s) => s.id === 2).brain, "legacy");
  const saved = await call(handler, "POST", "/v1/stations/2/brain", { body: { brain: "openclaw", base_version: 2 } });
  assert.deepEqual(saved.json, { station: 2, config_version: 3, brain: "openclaw" });
});

test("старый флаг записи не даёт новых прав; до агента запрос не доходит", async () => {
  const fixture = createFixtureAgent();
  let upstream = 0;
  fixture.updateConfig = async () => { upstream++; };
  const handler = appOf(fixture, { scopes: ["settings.read"] });
  assert.equal((await call(handler, "GET", "/v1/stations/2/settings")).status, 200);
  for (const [path, body] of [["alfred-mode", { alfred_mode: "live" }], ["brain", { brain: "openclaw" }]]) {
    assert.equal((await call(handler, "POST", `/v1/stations/2/${path}`, { body: { ...body, base_version: 1 } })).status, 403);
  }
  assert.equal((await call(handler, "GET", "/v1/stations/2/events")).status, 403);
  assert.equal(upstream, 0);
});

test("config: клиент передаёт один PUT с исходной версией; сырой 409 не утекает", async () => {
  const seen = [];
  const agent = createAgentClient({ baseUrl: "http://agent-service:4100", token: "fixture-token",
    async fetchImpl(url, init) {
      seen.push([init.method, new URL(url).pathname, init.body && JSON.parse(init.body)]);
      return init.method === "GET"
        ? new Response(JSON.stringify({ station: 2, config: { config_version: 7 }, history: ["private"] }))
        : new Response(JSON.stringify({ error: "internal-private", config: { config_version: 8 } }), { status: 409 });
    },
  });
  const handler = appOf(createFixtureAgent(), { agent, scopes: ["settings.read", "brain.set"] });
  assert.doesNotMatch((await call(handler, "GET", "/v1/stations/2/settings")).raw, /private|history/);
  const conflict = await call(handler, "POST", "/v1/stations/2/brain", { body: { brain: "legacy", base_version: 7, config: { secret: true } } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.type, "version_conflict");
  assert.doesNotMatch(conflict.raw, /internal-private/);
  assert.deepEqual(seen, [["GET", "/admin/stations/2/config", undefined],
    ["PUT", "/admin/stations/2/config", { base_version: 7, config: { brain: "legacy" } }]]);
});

test("события разделены по station_id, курсор не повторяет события, meta не утекает", async () => {
  const fixture = createFixtureAgent();
  fixture.audit.push(
    { id: 5, station_id: 2, event: "agent.llm", meta: JSON.stringify({ duration_ms: 21, state: "ok", text: "private", turn_id: "2-1800000000000" }) },
    { id: 4, station_id: 1, event: "voice.asr", meta: { ms: 14, token: "private" } },
    { id: 3, station_id: 2, event: "agent.start", meta: "{}" },
    { id: 6, station_id: 2, event: "admin.station.config", meta: "{}" },
  );
  const handler = appOf(fixture, { writesEnabled: false, scopes: ["events.read"] });
  const a = await call(handler, "GET", "/v1/stations/2/events?after=0");
  assert.deepEqual(a.json, { cursor: 5, events: [
    { stage: "agent", state: "started", duration_ms: null, turn_id: null },
    { stage: "llm", state: "ok", duration_ms: 21, turn_id: "2-1800000000000" },
  ] });
  assert.doesNotMatch(a.raw, /private|meta/);
  const b = await call(handler, "GET", "/v1/stations/1/events?after=3");
  assert.equal(b.json.cursor, 4);
  assert.deepEqual(b.json.events.map((event) => event.stage), ["asr"]);
  assert.deepEqual((await call(handler, "GET", "/v1/stations/2/events?after=5")).json, { cursor: 5, events: [] });
  assert.equal((await call(handler, "GET", "/v1/stations/2/events?after=-1")).status, 400);
  assert.equal((await call(handler, "GET", "/v1/stations/2/events", { token: "wrong" })).status, 401);
});

test("ответ и лог регистрации не содержат токен HA и токен агента", async () => {
  const handler = appOf(createFixtureAgent());
  const res = await call(handler, "POST", "/v1/stations", {
    token: TOKEN,
    body: { name: "Кухня", address: "192.168.88.42" },
  });
  const blob = `${res.raw}\n${res.logs.join("\n")}`;
  assert.equal(blob.includes(TOKEN), false);
  assert.equal(blob.includes("Bearer"), false);
  assert.equal(blob.includes("sk-"), false);
});

test("свежая успешная проверка даёт online, протухшая активность — unknown", () => {
  const fresh = linkState({ now: 10_000, probe: { ok: true, at: 9_000, ttlMs: 5_000 }, activity: { ts: 1, event: "voice.final" } });
  assert.equal(fresh.state, "online");
  assert.equal(fresh.source, "probe");
  const stale = linkState({ now: 20 * 60_000, activity: { ts: 1_000, event: "voice.final" } });
  assert.equal(stale.state, "unknown");
  assert.equal(stale.at, 1_000);
});
