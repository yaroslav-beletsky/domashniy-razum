import crypto from "node:crypto";
import http from "node:http";
import { stationId } from "./allow.mjs";
import { ALFRED_MODES, BRAIN_MODES, VOICES } from "./catalog.mjs";
import { buildSnapshot, catalogFrom } from "./view.mjs";
import { logLine, redact } from "./redact.mjs";
import { subnetOf } from "./net.mjs";
import { stationEvents } from "./station-events.mjs";
import { forwardTurnStream, validCursor } from './turn-stream.mjs';
import { voiceCapability, voiceOption, voicePanelId, voiceState, VOICE_STATIONS } from "./panel-voice.mjs";

export const API_VERSION = "1";
const SETTINGS_OPTIONS = {
  alfred_mode: ALFRED_MODES.map(({ id }) => id).filter((id) => id !== "dry_run"),
  brain: BRAIN_MODES.map(({ id }) => id),
};
const VERSIONED_ROUTES = new Map([
  ["GET settings", "settings.read"], ["GET events", "events.read"],
  ["GET turn-stream", "turns.read"],
  ["POST alfred-mode", "alfred.set"], ["POST brain", "brain.set"],
  ["GET voice", "voice.read"], ["POST voice", "voice.set"],
  ["GET voice-budget", "voice.read"], ["PATCH voice-budget", "voice.set"],
]);

const OPERATIONS = [
  { name: "describe", method: "GET", path: "/v1", write: false },
  { name: "stations", method: "GET", path: "/v1/stations", write: false },
  { name: "catalog", method: "GET", path: "/v1/catalog", write: false },
  { name: "register", method: "POST", path: "/v1/stations", write: true },
  { name: "station_settings", method: "GET", path: "/v1/stations/:id/settings", write: false, scope: "settings.read" },
  { name: "station_events", method: "GET", path: "/v1/stations/:id/events", write: false, scope: "events.read" },
  { name: "turn_stream", method: "GET", path: "/v1/stations/:id/turn-stream", write: false, scope: "turns.read" },
  { name: "set_alfred_mode", method: "POST", path: "/v1/stations/:id/alfred-mode", write: true, scope: "alfred.set" },
  { name: "set_brain", method: "POST", path: "/v1/stations/:id/brain", write: true, scope: "brain.set" },
  { name: "station_voice", method: "GET", path: "/v1/stations/:id/voice", write: false, scope: "voice.read" },
  { name: "set_station_voice", method: "POST", path: "/v1/stations/:id/voice", write: true, scope: "voice.set" },
  { name: "station_voice_budget", method: "GET", path: "/v1/stations/:id/voice-budget", write: false, scope: "voice.read" },
  { name: "set_station_voice_budget", method: "PATCH", path: "/v1/stations/:id/voice-budget", write: true, scope: "voice.set" },
  { name: "bind_agent", method: "POST", path: "/v1/stations/:id/agent", write: true },
  { name: "set_volume", method: "POST", path: "/v1/stations/:id/volume", write: true, available: false },
  { name: "speech_test", method: "POST", path: "/v1/stations/:id/speech-test", write: true, available: false },
  { name: "reboot", method: "POST", path: "/v1/stations/:id/reboot", write: false },
  { name: "restart_bridge", method: "POST", path: "/v1/stations/:id/restart-bridge", write: false },
];

/**
 * @param {{
 *   bridgeId: string,
 *   haToken: string,
 *   writesEnabled: boolean,
 *   scopes?: string[],
 *   turnStations?: string[] | number[],
 *   subnet: string,
 *   agent: object,
 *   registry: object,
 *   panelVoice?: (panelId: string, option?: string) => Promise<object>,
 *   volumeSupported?: boolean,
 *   speechSupported?: boolean,
 *   now?: () => number,
 * }} opts
 */
export function createApp(opts) {
  const now = opts.now ?? Date.now;
  const subnet = subnetOf(opts.subnet);
  const volumeSupported = opts.volumeSupported === true;
  const speechSupported = opts.speechSupported === true;
  const configuredScopes = new Set(Array.isArray(opts.scopes) ? opts.scopes : []);
  const scopes = new Set([...VERSIONED_ROUTES.values()].filter((scope) => configuredScopes.has(scope)));
  const turnStations = new Set((opts.turnStations ?? []).map(stationId).filter((id) => id !== null));
  if (turnStations.size === 0) scopes.delete('turns.read');
  if (!opts.panelVoice) scopes.delete("voice.read");
  if (!scopes.has("voice.read")) scopes.delete("voice.set");
  // Лимит ожидания читается из agent-service, поэтому живёт и без клиента панели.
  const budgetScopes = new Set();
  if (configuredScopes.has("voice.read")) budgetScopes.add("voice.read");
  if (budgetScopes.has("voice.read") && configuredScopes.has("voice.set")) budgetScopes.add("voice.set");

  async function loadStations() {
    const [stationsR, agentsR, auditR] = await Promise.all([
      opts.agent.stations(),
      opts.agent.agents(),
      opts.agent.audit(200),
    ]);
    if (!stationsR.ok) return { ok: false, error: stationsR.error, status: stationsR.status };
    const stations = Array.isArray(stationsR.data) ? stationsR.data : [];
    const agents = agentsR.ok && Array.isArray(agentsR.data) ? agentsR.data : [];
    const audit = auditR.ok && Array.isArray(auditR.data) ? auditR.data : [];
    return {
      ok: true,
      stations,
      agents,
      audit,
      auditKnown: auditR.ok,
      agentsKnown: agentsR.ok,
    };
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://bridge.local");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (req.method === "GET" && path === "/healthz") {
      return send(res, 200, { ok: true });
    }
    if (!authorized(req, opts.haToken)) {
      logLine("warn", "отклонён запрос без верного токена", { method: req.method, path });
      return send(res, 401, { error: { message: "неверный токен адаптера", type: "auth_error" } });
    }
    try {
      if (req.method === "GET" && path === "/v1") return send(res, 200, describe());
      if (req.method === "GET" && path === "/v1/catalog") return send(res, 200, await catalog());
      if (req.method === "GET" && path === "/v1/stations") return send(res, 200, await stations());
      const stationPath = /^\/v1\/stations\/([1-9]\d{0,9})(?:\/([a-z-]+))?$/.exec(path);
      if (req.method === "PATCH" && stationPath?.[2] === "voice-budget") {
        if (!budgetScopes.has("voice.set")) return send(res, ...problem(403, "forbidden", "нет права на операцию"));
        const id = stationId(stationPath[1]);
        if (id === null) return send(res, ...problem(400, "bad_request", "неверный id станции"));
        return send(res, ...(await voiceBudget(id, await readJson(req))));
      }
      const scope = stationPath && VERSIONED_ROUTES.get(`${req.method} ${stationPath[2]}`);
      if (scope) {
        const id = stationId(stationPath[1]);
        if (id === null) return send(res, ...problem(400, "bad_request", "неверный id станции"));
        const action = stationPath[2];
        if (action === "voice-budget") {
          if (!budgetScopes.has("voice.read")) return send(res, ...problem(403, "forbidden", "нет права на операцию"));
          return send(res, ...(await voiceBudget(id)));
        }
        if (!scopes.has(scope)) return send(res, ...problem(403, "forbidden", "нет права на операцию"));
        if (action === "settings") return send(res, ...(await settings(id)));
        if (action === "voice") {
          if (url.search) return send(res, ...problem(400, "bad_request", "параметры запроса не поддерживаются"));
          return send(res, ...(await voice(id, req.method === "POST", req.method === "POST" ? await readJson(req) : undefined)));
        }
        if (action === "events") return send(res, ...(await events(id, url.searchParams)));
        if (action === 'turn-stream') {
          if (!turnStations.has(id)) return send(res, ...problem(403, 'forbidden', 'нет доступа к станции'));
          const cursor = req.headers['last-event-id'];
          if ((cursor !== undefined && !validCursor(cursor)) || url.search) return send(res, ...problem(400, 'bad_request', 'неверный курсор событий'));
          const status = await forwardTurnStream({ agent: opts.agent, req, res, id, cursor });
          if (status && !res.destroyed) return send(res, ...problem(status, 'upstream', 'поток недоступен'));
          return;
        }
        return send(res, ...(await setMode(id, action === "brain" ? "brain" : "alfred_mode", await readJson(req))));
      }
      if (req.method === "POST" && stationPath && (stationPath[2] === "reboot" || stationPath[2] === "restart-bridge")) {
        const id = stationId(stationPath[1]);
        if (id === null) return send(res, 400, { error: { message: "неверный id станции", type: "bad_request" } });
        return send(res, ...(await power(id, stationPath[2])));
      }
      if (req.method === "POST" && !opts.writesEnabled) {
        return send(res, 403, { error: { message: "запись выключена", type: "forbidden" } });
      }
      if (req.method === "POST" && path === "/v1/stations") {
        return send(res, ...(await register(await readJson(req))));
      }
      if (req.method === "POST" && stationPath) {
        const id = stationId(stationPath[1]);
        if (id === null) return send(res, 400, { error: { message: "неверный id станции", type: "bad_request" } });
        const action = stationPath[2];
        const body = await readJson(req);
        if (action === "agent") return send(res, ...(await bindAgent(id, body)));
        if (action === "volume") return send(res, ...(await volume(id)));
        if (action === "speech-test") return send(res, ...(await speech(id)));
      }
      return send(res, 404, { error: { message: "не найдено", type: "not_found" } });
    } catch (err) {
      logLine("error", "сбой запроса", { method: req.method });
      return send(res, 500, { error: { message: "внутренняя ошибка", type: "server_error" } });
    }
  }

  function describe() {
    return {
      bridge_id: opts.bridgeId,
      api_version: API_VERSION,
      writes_enabled: opts.writesEnabled,
      scopes: [...scopes],
      ...(scopes.has("voice.read") ? { voice_stations: Object.keys(VOICE_STATIONS).map(Number) } : {}),
      lan_subnet: subnet ? `${subnet}.0/24` : null,
      operations: OPERATIONS.map((op) => ({
        ...op,
        available: op.available === false
          ? false
          : op.name?.includes("voice_budget") ? budgetScopes.has(op.scope) : op.scope ? scopes.has(op.scope) : op.write ? opts.writesEnabled : true,
        reason: op.available === false ? "мост не подтверждает поддержку" : undefined,
      })),
    };
  }

  async function catalog() {
    const agentsR = await opts.agent.agents();
    const agents = agentsR.ok && Array.isArray(agentsR.data) ? agentsR.data : [];
    return {
      bridge_id: opts.bridgeId,
      writes_enabled: opts.writesEnabled,
      agent_catalog_known: agentsR.ok,
      ...catalogFrom(agents),
      voices: VOICES.map(({ id, label }) => ({ id, label })),
      alfred_modes: ALFRED_MODES,
      brains: BRAIN_MODES,
    };
  }

  async function stations() {
    const loaded = await loadStations();
    if (!loaded.ok) {
      return {
        bridge_id: opts.bridgeId,
        available: false,
        error: loaded.error === "agent_unauthorized" ? "мост не пускает адаптер" : "мост недоступен",
        stations: [],
      };
    }
    return {
      bridge_id: opts.bridgeId,
      available: true,
      audit_known: loaded.auditKnown,
      stations: buildSnapshot({
        stations: loaded.stations,
        agents: loaded.agents,
        audit: loaded.auditKnown ? loaded.audit : [],
        now: now(),
        volumeSupported,
        speechSupported,
      }),
    };
  }

  async function register(body) {
    const name = typeof body?.name === "string" ? body.name : "";
    const address = typeof body?.address === "string" ? body.address : "";
    const result = await opts.registry.register({ name, address, subnet }, {
      load: async () => {
        const loaded = await opts.agent.stations();
        if (!loaded.ok || !Array.isArray(loaded.data)) return { ok: false };
        return { ok: true, stations: loaded.data };
      },
      create: async ({ device, name: cleanName }) => {
        const created = await opts.agent.createStation(device, cleanName, null);
        if (!created.ok) {
          return {
            conflict: created.error === "agent_conflict",
            status: created.status || 0,
            error: "мост не зарегистрировал станцию",
          };
        }
        const station = created.data ?? {};
        if (typeof station.id !== "number") return { error: "мост не вернул запись" };
        return { station: { id: station.id, device: station.device ?? device, name: station.name ?? cleanName, agent_id: station.agent_id ?? null } };
      },
    });
    if (result.error === "bridge_unavailable") {
      return [503, { error: { message: "мост недоступен, регистрация не выполнена", type: "unavailable" } }];
    }
    if (result.error) {
      const status = result.status === 409 ? 409 : 400;
      return [status, { error: { message: result.error, type: "bad_request" } }];
    }
    logLine("info", result.created ? "станция зарегистрирована" : "станция уже была", { device: result.station.device, id: result.station.id });
    return [result.created ? 201 : 200, { created: result.created, station: result.station }];
  }

  async function settings(id) {
    const result = await opts.agent.config(id);
    if (!result.ok) return configError(result);
    const config = result.data?.config;
    if (result.data?.station !== id || !validVersion(config?.config_version)) {
      return problem(502, "upstream", "мост не вернул версию настроек");
    }
    return [200, {
      station: id,
      config_version: config.config_version,
      alfred_mode: SETTINGS_OPTIONS.alfred_mode.includes(config.alfred_mode) ? config.alfred_mode : null,
      brain: SETTINGS_OPTIONS.brain.includes(config.brain) ? config.brain : null,
      options: SETTINGS_OPTIONS,
      permissions: [...scopes].filter((scope) => config.source !== "env" || !scope.endsWith(".set")),
    }];
  }

  async function voice(id, write, body) {
    if (!Object.hasOwn(VOICE_STATIONS, id)) return problem(404, "not_found", "для станции нет привязки голоса");
    const option = write && body && Object.keys(body).length === 1 ? voiceOption(body.voice) : null;
    if (write && !option) return problem(400, "bad_request", "нужен допустимый голос");
    const inventory = await opts.agent.stations();
    if (!inventory.ok) return problem(503, "upstream", "реестр станций недоступен");
    const panelId = voicePanelId(id, inventory.data, subnet);
    if (!panelId) return problem(409, "inventory_mismatch", "привязка станции не подтверждена реестром");
    const result = await opts.panelVoice(panelId, write ? option : undefined);
    if (result.status !== 200) {
      const code = result.data?.code;
      if (code === "voice_write_rejected") return problem(502, "voice_write_rejected", "колонка не приняла голос");
      if (code === "voice_unconfirmed") return problem(409, "voice_unconfirmed", "выбор голоса не подтверждён");
      if (code === "voice_read_failed" || code === "voice_bad_format") {
        return problem(502, code, "голос колонки не прочитался");
      }
      // Реестр панели заявил «эта колонка голос не меняет». Только для записи: чтение так
      // отклоняться не может — документ возможности приходит с кодом 200 (ветка ниже).
      if (write && code === "voice_control_unsupported") {
        return problem(409, "voice_control_unsupported", "смена голоса не поддерживается на этой колонке");
      }
      const status = [404, 409, 504].includes(result.status) ? result.status : 502;
      return problem(status, "upstream", "панель не подтвердила состояние голоса");
    }
    // Возможность признаётся только по документу из ответа 200 на чтение. Для такого документа
    // voiceState() вернул бы null, и мост ответил бы 502 unconfirmed, то есть «Нет связи».
    if (!write) {
      const capability = voiceCapability(id, result.data);
      if (capability) return [200, capability];
    }
    const state = voiceState(id, result.data);
    if (!state || (write && (state.option !== option ||
      (option === "inherit" && result.data.voice !== result.data.defaultVoice)))) {
      return problem(502, "unconfirmed", "панель не подтвердила применение голоса");
    }
    return [200, state];
  }

  const BUDGET = { min: 8, max: 24 };

  function budgetOf(id, data) {
    const row = data ?? {};
    const bounds = Number.isInteger(row.min_s) && Number.isInteger(row.max_s) && Number.isInteger(row.step_s);
    const seconds = (value) => Number.isInteger(value) && bounds && value >= row.min_s && value <= row.max_s && row.step_s === 1;
    if (row.station_id !== id || !bounds || row.min_s !== BUDGET.min || row.max_s !== BUDGET.max || !seconds(row.default_s)
      || !seconds(row.effective_s) || !(row.override_s === null || seconds(row.override_s))) return null;
    return {
      station_id: id, default_s: row.default_s, override_s: row.override_s, effective_s: row.effective_s,
      min_s: row.min_s, max_s: row.max_s, step_s: 1,
    };
  }

  async function voiceBudget(id, body) {
    if (!Object.hasOwn(VOICE_STATIONS, id)) return problem(404, "not_found", "для станции нет привязки голоса");
    const write = body !== undefined;
    if (write && (Object.keys(body).length !== 1
      || !(body.override_s === null || (Number.isInteger(body.override_s) && body.override_s >= BUDGET.min && body.override_s <= BUDGET.max)))) {
      return problem(400, "bad_request", "нужно целое время ожидания или null");
    }
    const inventory = await opts.agent.stations();
    if (!inventory.ok) return problem(503, "upstream", "реестр станций недоступен");
    if (!voicePanelId(id, inventory.data, subnet)) return problem(409, "inventory_mismatch", "привязка станции не подтверждена реестром");
    const result = write ? await opts.agent.setVoiceBudget(id, body.override_s) : await opts.agent.voiceBudget(id);
    if (!result.ok) {
      const status = result.status === 404 ? 404 : result.status === 403 ? 403 : statusOf(result);
      return problem(status, "upstream", "лимит ожидания недоступен");
    }
    const budget = budgetOf(id, result.data);
    if (!budget || (write && budget.override_s !== body.override_s)) {
      return problem(502, "unconfirmed", "agent-service не подтвердил лимит ожидания");
    }
    return [200, budget];
  }

  async function setMode(id, field, body) {
    const value = body?.[field];
    const base = body?.base_version;
    if (!validVersion(base) || !SETTINGS_OPTIONS[field].includes(value)) {
      return problem(400, "bad_request", "нужны допустимый режим и целая base_version");
    }
    // Агент сам дополняет config актуальными полями и проверяет base_version атомарно.
    const result = await opts.agent.updateConfig(id, base, { [field]: value });
    if (!result.ok) return configError(result);
    const config = result.data?.config;
    if (result.data?.station !== id || !validVersion(config?.config_version)
      || config.config_version <= base || config[field] !== value) {
      return problem(502, "upstream", "мост не подтвердил новую версию настроек");
    }
    return [200, { station: id, config_version: config.config_version, [field]: value }];
  }

  async function events(id, params) {
    const cursors = params.getAll("after");
    const cursor = cursors[0] ?? "0";
    const after = Number(cursor);
    if (cursors.length > 1 || !/^(?:0|[1-9]\d{0,15})$/.test(cursor) || !validVersion(after)) {
      return problem(400, "bad_request", "неверный курсор событий");
    }
    // Короткое объединение параллельных чтений разных станций: upstream-журнал общий.
    const result = await auditSnapshot();
    if (!result.ok) return configError(result);
    if (!Array.isArray(result.data)) return problem(502, "upstream", "мост не вернул журнал");
    return [200, stationEvents(result.data, id, after)];
  }

  let auditInFlight;
  function auditSnapshot() {
    return auditInFlight ??= opts.agent.audit(200).finally(() => { auditInFlight = undefined; });
  }

  async function bindAgent(id, body) {
    const agentId = body?.agent_id === null ? null : Number(body?.agent_id);
    if (agentId !== null && !Number.isInteger(agentId)) {
      return [400, { error: { message: "agent_id: целое или null", type: "bad_request" } }];
    }
    const result = await opts.agent.bindAgent(id, agentId);
    if (!result.ok) return [statusOf(result), { error: { message: publicAgentError(result, "мост не принял привязку"), type: "upstream" } }];
    return [200, { station: id, agent_id: agentId }];
  }

  async function power(id, action) {
    const result = action === "reboot" ? await opts.agent.reboot(id) : await opts.agent.restartBridge(id);
    if (!result.ok) return [statusOf(result), { error: { message: publicAgentError(result, "колонка не подтвердила команду"), type: "upstream" } }];
    logLine("info", action === "reboot" ? "колонка перезагружается" : "мост колонки перезапускается", { id });
    return [200, { ok: true, station: id, action }];
  }

  async function volume(id) {
    return [501, { outcome: "unsupported", station: id, error: { message: "громкость не поддерживается мостом", type: "unsupported" } }];
  }

  async function speech(id) {
    return [501, { outcome: "unsupported", station: id, error: { message: "тест озвучки не поддерживается мостом", type: "unsupported" } }];
  }

  return handle;
}

export function createServer(opts) {
  const handle = createApp(opts);
  return http.createServer((req, res) => { void handle(req, res); });
}

function authorized(req, token) {
  if (!token) return false;
  const header = req.headers.authorization ?? "";
  const got = header.startsWith("Bearer ") ? header.slice(7) : "";
  const key = crypto.createHash("sha256").update("ha-bridge-auth").digest();
  const left = crypto.createHmac("sha256", key).update(got).digest();
  const right = crypto.createHmac("sha256", key).update(token).digest();
  return crypto.timingSafeEqual(left, right);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 16_384) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (size === 0) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { resolve({ __invalid: true }); }
    });
    req.on("error", reject);
  });
}

function send(res, status, body) {
  const safe = redact(body);
  const payload = JSON.stringify(safe);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

function publicAgentError(result, fallback) {
  if (result.error === "agent_unauthorized") return "мост не пускает адаптер";
  if (result.error === "agent_not_found") return "станция не найдена";
  if (result.error === "agent_rejected" || result.error === "agent_conflict") return fallback;
  if (result.error === "agent_timeout" || result.error === "agent_unreachable") return "мост недоступен";
  return fallback;
}

function statusOf(result) {
  if (result.status === 401 || result.status === 403) return 502;
  if (result.status === 404) return 404;
  if (result.status === 400 || result.status === 409) return result.status;
  if (!result.status) return 503;
  return 502;
}

function validVersion(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function problem(status, type, message) {
  return [status, { error: { type, message } }];
}

function configError(result) {
  if (result.status === 409) return problem(409, "version_conflict", "настройки уже изменились");
  return problem(statusOf(result), "upstream", publicAgentError(result, "мост не принял запрос"));
}
