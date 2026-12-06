import { isIPv4 } from "node:net";

/** No DNS, implicit subnet, emulator, or ambiguous non-canonical IPv4. */
export function stationAddress(value: unknown, subnet = process.env.STATIONS_LAN_SUBNET?.trim() ?? "") {
  if (typeof value !== "string") return null;
  const m = /^([\d.]+)(?:[:-]([1-9]\d{0,4}))?$/.exec(value);
  if (!m || m[0] !== value || !isIPv4(m[1])) return null;
  const [a, b, c, d] = m[1].split(".").map(Number);
  const port = Number(m[2] ?? 5555);
  if (`${a}.${b}.${c}` !== subnet || d === 0 || d === 255 || port > 65535 ||
    !(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) return null;
  return { ip: m[1], port, serial: `${m[1]}:${port}`, panelId: `${m[1]}-${port}` };
}
