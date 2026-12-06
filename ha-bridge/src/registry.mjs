import { normalizeStationAddress } from "./net.mjs";

/**
 * Один процесс, одна очередь. Чтение списка агента и запись стоят в ней вместе:
 * второй POST на тот же адрес ждёт первого и видит уже записанную станцию.
 * Если агент ответил 400 или 409, очередь перечитывает список. Строка с тем
 * же device — существующая запись. Строки нет — исходный статус без текста агента.
 */
export function createRegistry() {
  let chain = Promise.resolve();
  const byDevice = new Map();

  function run(fn) {
    const next = chain.then(fn, fn);
    chain = next.then(() => undefined, () => undefined);
    return next;
  }

  function remember(station) {
    if (!station || typeof station.device !== "string" || typeof station.id !== "number") return;
    byDevice.set(station.device, {
      id: station.id,
      device: station.device,
      name: station.name ?? null,
      agent_id: station.agent_id ?? null,
    });
  }

  return {
    rememberAll(stations) {
      return run(async () => {
        for (const station of stations ?? []) remember(station);
      });
    },
    get(device) {
      return byDevice.get(device);
    },
    /**
     * @param {{ name?: string, address?: string, subnet?: string }} input
     * @param {{ load: () => Promise<{ok: boolean, stations?: object[]}>, create: (row: object) => Promise<object> }} agent
     */
    register(input, agent) {
      return run(async () => {
        const address = normalizeStationAddress(input?.address ?? input?.ip, input?.subnet);
        if (address.error) return { error: address.error };
        const name = cleanLabel(input?.name);
        if (!name) return { error: "нужно имя станции" };

        const loaded = await agent.load();
        if (!loaded?.ok) return { error: "bridge_unavailable" };
        for (const station of loaded.stations ?? []) remember(station);

        const existing = byDevice.get(address.device);
        if (existing) return { station: existing, created: false };

        const created = await agent.create({ device: address.device, ip: address.ip, name });
        if (created?.station && typeof created.station.id === "number") {
          remember({ ...created.station, device: created.station.device || address.device });
          return { station: byDevice.get(address.device), created: true };
        }

        if (!created?.conflict) {
          return { error: created?.error || "мост не зарегистрировал станцию", status: created?.status || 400 };
        }
        const again = await agent.load();
        if (again?.ok) {
          for (const station of again.stations ?? []) remember(station);
          const found = byDevice.get(address.device);
          if (found) return { station: found, created: false };
        }
        return { error: "мост не зарегистрировал станцию", status: created.status || 400 };
      });
    },
  };
}

export function cleanLabel(value) {
  const text = String(value ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 60);
  return text || "";
}
