import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { config } from "./config.js";
import { db, type AgentRow, type StationRow } from "./db.js";
import { notify } from './notify/max.js';

export function hashStationKey(key: string): string {
  return crypto.createHmac("sha256", config.pepper).update(key).digest("hex");
}

export function generateStationKey(device: string): string {
  const rand = crypto.randomBytes(18).toString("hex");
  return `sk-station-${device}-${rand}`;
}

const qStation = db.prepare("SELECT * FROM stations WHERE key_hash = ?");
const qAgent = db.prepare("SELECT * FROM agents WHERE id = ?");

export interface AuthedStation {
  station: StationRow;
  agent: AgentRow | null;
}

const stationBearer = /^Bearer\s+(sk-station-[A-Za-z0-9._-]+)$/;

export function authStation(req: Request): AuthedStation | null {
  const h = req.headers.authorization ?? "";
  const m = stationBearer.exec(h);
  if (!m) return null;
  const station = qStation.get(hashStationKey(m[1])) as StationRow | undefined;
  if (!station) return null;
  const agent = station.agent_id
    ? (qAgent.get(station.agent_id) as AgentRow | undefined)
    : undefined;
  return { station, agent: agent ?? null };
}

export function requireStation(req: Request, res: Response, next: NextFunction) {
  const authed = authStation(req);
  if (!authed) {
    const key = stationBearer.exec(req.headers.authorization ?? '')?.[1];
    const device = key?.match(/^sk-station-([A-Za-z0-9._-]+)-[a-f0-9]{36}$/)?.[1] ?? 'unknown';
    notify({kind:'auth.bad_key',stationKey:device,dedupMs:1_800_000,details:`Неверный ключ sk-station-${device}; IP ${req.ip}`});
    res.status(401).json({ error: { message: "invalid station key", type: "auth_error" } });
    return;
  }
  (req as any).authedStation = authed;
  next();
}

const station = '/stations/[1-9][0-9]{0,14}';
const agent = '/agents/[1-9][0-9]{0,14}';
const mcp = '/mcp/[1-9][0-9]{0,14}';
const common = [
  ['GET', '/stations', '/agents', '/audit', `${station}/config`, `${station}/voice-budget`],
  ['POST', '/stations'], ['PUT', `${station}/agent`, `${station}/config`], ['PATCH', `${station}/voice-budget`],
];
const ha = [['GET', `${station}/agent`, `${station}/turn-stream`], ['POST', `${station}/reboot`, `${station}/restart-bridge`]];
const panel = [['GET', agent, '/mcp', `${mcp}/tools`, `${station}/local-control`],
  ['PATCH', station, agent], ['POST', '/agents', `${agent}/test`, `${station}/local-control`, `${station}/config/rollback`, `${station}/key`],
  ['DELETE', agent, `${station}/key`]];
const owner = [['GET', '/voice-settings', '/home/status', '/mcp/owner', `${mcp}/secrets`],
  ['PATCH', '/voice-settings', `${station}/voice-delay-probe`, mcp],
  ['POST', '/mcp', `${mcp}/refresh`],
  ['PUT', `${mcp}/secrets`], ['DELETE', mcp, '/sessions/[^/]+']];
const compile = (rules: string[][]) => rules.map(([method, ...paths]) => ({ method, path: new RegExp(`^(?:${paths.join('|')})$`) }));
const permissions = { owner: compile([...common, ...ha, ...panel, ...owner]), ha: compile([...common, ...ha]), panel: compile([...common, ...panel]) };

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!config.adminToken) {
    res.status(503).json({ error: { message: "admin token not configured", type: "config_error" } });
    return;
  }
  const h = req.headers.authorization ?? "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  const got = crypto.createHash('sha256').update(token).digest();
  const credentials = { owner: config.adminToken, ha: config.haAdminToken, panel: config.panelAdminToken };
  const matches = (Object.keys(credentials) as Array<keyof typeof credentials>).filter(role => {
    const secret = credentials[role];
    return crypto.timingSafeEqual(got, crypto.createHash('sha256').update(secret).digest()) && !!secret;
  });
  if (matches.length !== 1) {
    res.status(401).json({ error: { message: "invalid admin token", type: "auth_error" } });
    return;
  }
  if (!permissions[matches[0]].some(rule => req.method === rule.method && rule.path.test(req.path))) {
    res.status(403).json({ error: { message: "operation not permitted", type: "forbidden" } });
    return;
  }
  next();
}
