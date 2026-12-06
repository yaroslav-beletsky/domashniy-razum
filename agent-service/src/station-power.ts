import { execFile } from "node:child_process";

import { config } from "./config.js";
import { stationAddress } from "./station-network.js";

const BRIDGE_CONTROL = "/data/opt/quasar-bridge/app/control.sh";

/**
 * Две команды и ничего больше. Адрес берётся из записи станции и проходит
 * проверку домашней подсети. Строка с колонки в ответ не копируется.
 */
export async function runStationPower(
  device: string,
  action: "reboot" | "restart-bridge",
): Promise<{ ok: boolean }> {
  const target = stationAddress(device);
  if (!target) return { ok: false };
  const args = action === "reboot"
    ? ["-s", target.serial, "reboot"]
    : ["-s", target.serial, "shell", "sh", BRIDGE_CONTROL, "restart"];
  const timeout = action === "reboot" ? 15_000 : 45_000;
  const out = await adb(args, timeout);
  if (!out.ok) return { ok: false };
  if (action === "restart-bridge" && /did not become ready|fail|usage|in progress|configuration rejected|"level":"ERROR"/i.test(out.text)) {
    return { ok: false };
  }
  return { ok: true };
}

function adb(args: string[], timeoutMs: number): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolve) => {
    execFile(config.adbPath, args, { timeout: timeoutMs, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      const text = `${stdout ?? ""}${stderr ?? ""}`.slice(0, 4000);
      resolve({ ok: !err, text });
    });
  });
}
