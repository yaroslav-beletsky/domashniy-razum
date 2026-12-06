import { agentBaseUrl, auditLimit, stationId } from "./allow.mjs";

/**
 * Узкий клиент admin API agent-service.
 * Подтверждено чтением agent-service/src/routes/admin.ts (дерево, не живой образ):
 *   GET  /admin/stations
 *   GET  /admin/stations/:id/config
 *   GET  /admin/stations/:id/agent
 *   PUT  /admin/stations/:id/agent          { agent_id }
 *   PUT  /admin/stations/:id/config         { base_version, config }
 *   POST /admin/stations                    { device, name, agent_id }
 *   GET  /admin/agents
 *   GET  /admin/audit?limit=
 *   POST /admin/stations/:id/reboot
 *   POST /admin/stations/:id/restart-bridge
 * Адрес агента проверяется до первого запроса. id станции и limit — только целые.
 * Текст ошибки агента наружу не копируется: он может содержать эхо запроса.
 * Повтор device в дереве admin.ts отвечает 400 (UNIQUE), не 409. Только
 * POST /admin/stations помечает оба статуса agent_conflict: адаптер перечитывает
 * список. На остальных маршрутах 400 остаётся отказом, без текста агента.
 * Живой образ на .207 этим кодом не проверялся.
 */
export function createAgentClient({ baseUrl, token, allowHosts = [], fetchImpl = fetch, timeoutMs = 4000 }) {
  const root = agentBaseUrl(baseUrl, allowHosts);

  async function call(method, path, body) {
    if (!root || !token) return { ok: false, status: 0, error: "agent_not_configured" };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${root}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch { data = null; }
      }
      if (!res.ok) return { ok: false, status: res.status, error: errorOf(res.status, method, path) };
      return { ok: true, status: res.status, data };
    } catch (err) {
      const error = err?.name === "AbortError" ? "agent_timeout" : "agent_unreachable";
      return { ok: false, status: 0, error };
    } finally {
      clearTimeout(timer);
    }
  }

  function stationPath(id, suffix) {
    const safe = stationId(id);
    if (safe === null) return null;
    return `/admin/stations/${safe}${suffix}`;
  }

  return {
    configured: Boolean(root),
    async turnStream(id, cursor, signal) {
      const path = stationPath(id, '/turn-stream');
      if (!path || !root || !token) return null;
      const connect = new AbortController();
      const timer = setTimeout(() => connect.abort(), timeoutMs);
      try {
        return await fetchImpl(`${root}${path}`, {
          headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream', ...(cursor ? { 'last-event-id': cursor } : {}) },
          signal: AbortSignal.any([signal, connect.signal]), redirect: 'error',
        });
      } finally {
        clearTimeout(timer);
      }
    },
    stations: () => call("GET", "/admin/stations"),
    audit: (limit = 200) => {
      const safe = auditLimit(limit);
      if (safe === null) return Promise.resolve({ ok: false, status: 0, error: "bad_limit" });
      return call("GET", `/admin/audit?limit=${safe}`);
    },
    agents: () => call("GET", "/admin/agents"),
    config: (id) => {
      const path = stationPath(id, "/config");
      return path ? call("GET", path) : Promise.resolve({ ok: false, status: 0, error: "bad_id" });
    },
    agentOf: (id) => {
      const path = stationPath(id, "/agent");
      return path ? call("GET", path) : Promise.resolve({ ok: false, status: 0, error: "bad_id" });
    },
    bindAgent: (id, agentId) => {
      const path = stationPath(id, "/agent");
      if (!path) return Promise.resolve({ ok: false, status: 0, error: "bad_id" });
      if (agentId !== null && stationId(agentId) === null) {
        return Promise.resolve({ ok: false, status: 0, error: "bad_id" });
      }
      return call("PUT", path, { agent_id: agentId });
    },
    updateConfig: (id, baseVersion, config) => {
      const path = stationPath(id, "/config");
      return path ? call("PUT", path, { base_version: baseVersion, config }) : Promise.resolve({ ok: false, status: 0, error: "bad_id" });
    },
    reboot: (id) => {
      const path = stationPath(id, "/reboot");
      return path ? call("POST", path, {}) : Promise.resolve({ ok: false, status: 0, error: "bad_id" });
    },
    restartBridge: (id) => {
      const path = stationPath(id, "/restart-bridge");
      return path ? call("POST", path, {}) : Promise.resolve({ ok: false, status: 0, error: "bad_id" });
    },
    createStation: (device, name, agentId) => call("POST", "/admin/stations", {
      device, name, ...(agentId ? { agent_id: agentId } : {}),
    }),
    voiceBudget: (id) => {
      const path = stationPath(id, "/voice-budget");
      return path ? call("GET", path) : Promise.resolve({ ok: false, status: 0, error: "bad_id" });
    },
    setVoiceBudget: (id, overrideS) => {
      const path = stationPath(id, "/voice-budget");
      return path ? call("PATCH", path, { override_s: overrideS }) : Promise.resolve({ ok: false, status: 0, error: "bad_id" });
    },
  };
}

function errorOf(status, method, path) {
  if (status === 401 || status === 403) return "agent_unauthorized";
  if (status === 404) return "agent_not_found";
  const creating = method === "POST" && path === "/admin/stations";
  if (status === 409 || (status === 400 && creating)) return "agent_conflict";
  if (status === 400) return "agent_rejected";
  return "agent_unreachable";
}
