// Фикстура admin API по дереву agent-service/src/routes/admin.ts.
// Это не живой образ .207. Поля, которых в дереве нет (voice станции, probe),
// фикстура не выдумывает как подтверждённые.

export const HOME = {
  id: 1,
  slug: "home",
  model: "litellm/home",
  tools_enabled: [],
  stations_bound: 3,
  system_prompt: "секретный промпт sk-station-do-not-leak",
};

export const STATIONS = [
  { id: 1, device: "192.168.88.48-5555", agent_id: 1, name: "Кабинет", room: "Кабинет", alfred_mode: "off", brain: "legacy", created_at: 1, agent_slug: "home", has_key: 1 },
  { id: 2, device: "192.168.88.79-5555", agent_id: 1, name: "Детская", room: "Детская", alfred_mode: "shadow", brain: "legacy", created_at: 2, agent_slug: "home", has_key: 1 },
  { id: 10, device: "192.168.88.27-5555", agent_id: 1, name: "Гостинная", room: "Гостинная", alfred_mode: "off", brain: "openclaw", created_at: 3, agent_slug: "home", has_key: 1 },
];

export function createFixtureAgent({
  now = () => Date.now(),
  fail = false,
  unauthorized = false,
  conflict = false,
  duplicateStatus = 400,
} = {}) {
  const stations = STATIONS.map((row) => ({ ...row }));
  const agents = [{ ...HOME }];
  const audit = [];
  let seq = 100;

  function pushAudit(stationId, event) {
    audit.unshift({ id: seq, ts: now(), station_id: stationId, agent_id: 1, event, meta: "{}" });
    seq += 1;
  }

  return {
    stations, agents, audit, pushAudit,
    stationsCall: () => fail
      ? Promise.resolve({ ok: false, status: 0, error: "agent_unreachable" })
      : unauthorized
        ? Promise.resolve({ ok: false, status: 401, error: "agent_unauthorized" })
        : Promise.resolve({ ok: true, status: 200, data: stations.map((row) => ({ ...row })) }),
    agentsCall: () => Promise.resolve({ ok: true, status: 200, data: agents.map((row) => ({ ...row })) }),
    auditCall: () => Promise.resolve({ ok: true, status: 200, data: audit.map((row) => ({ ...row })) }),
    async createStation(device, name) {
      const existing = stations.find((row) => row.device === device);
      if (existing) return { ok: true, status: 200, data: { ...existing } };
      // Живой admin.ts на UNIQUE отвечает 400 и кладёт в тело текст исключения.
      // Адаптер этот текст не копирует. 409 оставлен отдельным режимом теста.
      if (conflict) {
        const status = duplicateStatus === 409 ? 409 : 400;
        return { ok: false, status, error: "agent_conflict", leak: "UNIQUE constraint failed: stations.device sk-do-not-leak" };
      }
      const row = {
        id: Math.max(...stations.map((s) => s.id)) + 1,
        device, name, room: null, agent_id: null, alfred_mode: "off", brain: "legacy",
        created_at: now(), agent_slug: null, has_key: 0,
      };
      stations.push(row);
      pushAudit(row.id, "admin.station.create");
      return { ok: true, status: 201, data: { id: row.id, device, name, agent_id: null, room: null, created_at: row.created_at } };
    },
    async config(id) {
      const row = stations.find((s) => s.id === id);
      if (!row) return { ok: false, status: 404, error: "not found" };
      const { alfred_mode, brain, config_version = 1 } = row;
      return { ok: true, status: 200, data: { station: id, config: { alfred_mode, brain, config_version } } };
    },
    async updateConfig(id, base, patch) {
      const row = stations.find((s) => s.id === id);
      if (!row) return { ok: false, status: 404, error: "not found" };
      if ((row.config_version ?? 1) !== base) return { ok: false, status: 409, error: "agent_conflict" };
      if (patch.alfred_mode) row.alfred_mode = patch.alfred_mode;
      if (patch.brain) row.brain = patch.brain;
      row.config_version = base + 1;
      pushAudit(id, "admin.station.config");
      return { ok: true, status: 200, data: { station: id, config: { config_version: row.config_version, ...patch } } };
    },
    budgets: new Map(),
    async voiceBudget(id) {
      if (!stations.some((s) => s.id === id)) return { ok: false, status: 404, error: "agent_not_found" };
      const override = this.budgets.has(id) ? this.budgets.get(id) : null;
      return { ok: true, status: 200, data: { station_id: id, default_s: 12, override_s: override, effective_s: override ?? 12, min_s: 8, max_s: 24, step_s: 1 } };
    },
    async setVoiceBudget(id, override) {
      if (!stations.some((s) => s.id === id)) return { ok: false, status: 404, error: "agent_not_found" };
      this.budgets.set(id, override);
      return this.voiceBudget(id);
    },
    async bindAgent(id, agentId) {
      const row = stations.find((s) => s.id === id);
      if (!row) return { ok: false, status: 404, error: "not found" };
      if (agentId !== null && !agents.some((a) => a.id === agentId)) {
        return { ok: false, status: 404, error: "agent not found" };
      }
      row.agent_id = agentId;
      row.agent_slug = agentId === null ? null : agents.find((a) => a.id === agentId)?.slug ?? null;
      pushAudit(id, "admin.station.bind");
      return { ok: true, status: 200, data: { station: id, agent_id: agentId } };
    },
  };
}

export function clientFrom(fixture) {
  return {
    stations: () => fixture.stationsCall(),
    agents: () => fixture.agentsCall(),
    audit: () => fixture.auditCall(),
    createStation: (...args) => fixture.createStation(...args),
    updateConfig: (...args) => fixture.updateConfig(...args),
    bindAgent: (...args) => fixture.bindAgent(...args),
    config: (...args) => fixture.config(...args),
    voiceBudget: (...args) => fixture.voiceBudget(...args),
    setVoiceBudget: (...args) => fixture.setVoiceBudget(...args),
    agentOf: async () => ({ ok: false, status: 404, error: "not used" }),
  };
}
