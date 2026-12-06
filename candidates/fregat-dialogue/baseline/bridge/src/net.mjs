import { isIPv4 } from "node:net";

/**
 * Домашняя /24. Только канонический IPv4 хоста: без DNS, без адреса сети и broadcast.
 * Порт в адресе либо отсутствует, либо равен фиксированному 5555.
 * @returns {{ ip: string, device: string } | { error: string }}
 */
export function normalizeStationAddress(value, subnet) {
  if (typeof value !== "string") return { error: "адрес должен быть строкой IPv4" };
  const raw = value.trim();
  const m = /^([\d.]+)(?:[:-](\d+))?$/.exec(raw);
  if (!m || m[0] !== raw) return { error: "нужен IPv4 без имени и без пути" };
  const ip = m[1];
  if (!isIPv4(ip) || ip !== canonicalIpv4(ip)) return { error: "нужен канонический IPv4" };
  const parts = ip.split(".").map(Number);
  const [a, b, c, d] = parts;
  const prefix = `${a}.${b}.${c}`;
  if (!subnet || prefix !== subnet) return { error: `адрес вне домашней сети ${subnet}.0/24` };
  if (d === 0 || d === 255) return { error: "адрес сети и broadcast не регистрируются" };
  if (!(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) {
    return { error: "нужен частный IPv4" };
  }
  if (m[2] !== undefined && Number(m[2]) !== 5555) return { error: "порт фиксирован: 5555" };
  return { ip, device: `${ip}-5555` };
}

function canonicalIpv4(ip) {
  return ip.split(".").map((part) => String(Number(part))).join(".");
}

export function subnetOf(prefix) {
  const raw = String(prefix ?? "").trim();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (!m) return "";
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return "";
  return parts.join(".");
}
