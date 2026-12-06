/**
 * Runtime файлового режима MCP (ЭТАП 2 lanes-mcp, §3.3–3.5): hot reload
 * владельческого конфига с last-known-good, tools/list с кэшем, immutable
 * projection (лимиты/дедуп/бюджет дескрипторов) и исполнение вызовов по
 * общему контракту.
 *
 * Hot reload (§3.3):
 *  - fs.watch + debounce и poll/mtime fallback (2 с) — в docker bind-mount
 *    событий может не быть, опрос обязателен;
 *  - кандидат валидируется целиком (owner-config.ts); ошибка → рабочая
 *    версия сохраняется (last-known-good), audit несёт причину и хэш;
 *  - идентичный хэш конфига — no-op (без лишнего аудита);
 *  - удаление/выключение сервера действует на новые вызовы сразу после
 *    swap; уже начатая write не отменяется и не повторяется;
 *  - неудачный refresh НЕ отбирает ранее полученные tools (права владельца
 *    не переписываются сбоем unavailable-сервера).
 *
 * Контракт исполнения (§3.5): operation_id создаётся до вызова для write,
 * ровно один upstream-вызов без retry; connect-сбой (запрос не уходил) →
 * unavailable без мутации; таймаут/обрыв ПОСЛЕ отправки write →
 * unconfirmed + mutated; таймаут дедлайна хода = min(server, остаток).
 *
 * Отсутствующий/неоднозначный side_effect сервера → write
 * (annotations.readOnlyHint — единственный источник «read», недоверенная
 * подсказка, но fail-closed: не объявил — мутирующий).
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { audit } from "../db.js";
import { config } from "../config.js";
import { loadSecrets, getSecret } from "../secrets.js";
import { compress } from "./tools.js";
import { operationId } from "../home/ops.js";
import {
  parseOwnerConfig,
  resolveOwnerEnv,
  ownerDefHash,
  type McpOwnerServerDef,
  type McpOwnerConfig,
} from "./owner-config.js";

// ---------- адаптер-типы (совместимы с tools/registry.ts ToolDescriptor) ----------

export interface OwnerMcpToolDescriptor {
  /** Каноническое имя mcp__<slug>__<upstream_tool>. */
  name: string;
  version: string;
  description: string;
  capabilities: string;
  input_schema: Record<string, unknown>;
  /** annotations.readOnlyHint === true → read; иначе write (fail-closed). */
  side_effect: "read" | "write";
  target_kind: "external";
  reversibility: "reversible" | "irreversible";
  confirmation: "none" | "user";
  readback: "none" | "required";
  timeout_ms: number;
  executor: "mcp";
  /** Adapter-internal: сервер и исходное имя инструмента. */
  slug: string;
  tool: string;
}

export interface OwnerMcpSnapshot {
  version: string;
  tools: OwnerMcpToolDescriptor[];
  /** Не спроецированные инструменты (лимиты/дедуп/бюджет) — для диагностики. */
  omitted: string[];
}

export interface OwnerExecCtx {
  station: { id: number };
  agent: { id: number };
  /** dry_run станции: write блокируется до вызова upstream. */
  mutations: "allow" | "block";
  /** Остаток до дедлайна turn, мс. */
  remainingMs: () => number;
  turnId: string;
}

export interface OwnerExecResult {
  ok: boolean;
  text: string;
  voice?: string;
  outcome?: "executed" | "no_op" | "unconfirmed" | "unavailable" | "rejected";
  operationId?: string;
  ms: number;
  mutated?: boolean;
}

// ---------- deps (тестовый шов; прод — SDK поверх http/sse/stdio) ----------

export type OwnerCallResult =
  | { kind: "ok"; isError: boolean; text: string }
  | { kind: "timeout" }
  | { kind: "connect" }
  | { kind: "call" };

export interface OwnerMcpDeps {
  listTools(
    def: McpOwnerServerDef,
    env: Record<string, string>,
    timeoutMs: number,
  ): Promise<{ tool: string; description: string; schema: unknown; readOnly: boolean }[]>;
  callTool(
    def: McpOwnerServerDef,
    env: Record<string, string>,
    tool: string,
    args: unknown,
    timeoutMs: number,
  ): Promise<OwnerCallResult>;
}

let depsForTests: OwnerMcpDeps | null = null;
export function _setOwnerMcpDepsForTests(d: OwnerMcpDeps | null): void {
  depsForTests = d;
}
const deps = (): OwnerMcpDeps => depsForTests ?? sdkDeps();

// ---------- состояние ----------

const CIRCUIT_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 60_000;
/** Сериализованные дескрипторы в промпте (§3.4). */
const DESCRIPTOR_BUDGET = 12_000;
const DESCRIPTION_CAP = 800;

interface OwnerTool {
  slug: string;
  name: string;
  tool: string;
  description: string;
  schema: unknown;
  readOnly: boolean;
}

interface OwnerServerState {
  def: McpOwnerServerDef;
  defHash: string;
  /** Раскрытые env/headers ($REF → значения; в audit/dump не печатаются). */
  env: Record<string, string>;
  tools: OwnerTool[] | null;
  status: "pending" | "ok" | "unavailable";
  listedAt: number | null;
  listing: Promise<void> | null;
}

let current: { config: McpOwnerConfig | null; servers: Map<string, OwnerServerState> } = {
  config: null,
  servers: new Map(),
};
let snapshotCache: OwnerMcpSnapshot | null = null;

// ---------- SDK-транспорт (прод) ----------

interface Conn {
  client: Client;
  transport: Transport;
  defHash: string;
  /** Отпечаток раскрытого env (секреты): смена значения $REF должна
   *  пересоздавать соединение — заголовки запекаются при connect. */
  envKey: string;
  failStreak: number;
  circuitOpenUntil: number;
}
const conns = new Map<string, Conn>();

function headersOf(env: Record<string, string>): Record<string, string> {
  return { ...env };
}

async function closeConn(slug: string): Promise<void> {
  const conn = conns.get(slug);
  conns.delete(slug);
  if (conn) {
    try {
      await conn.client.close();
    } catch {
      /* ignore */
    }
  }
}

async function ensureConn(
  def: McpOwnerServerDef,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<Conn> {
  const envKey = JSON.stringify(env);
  const existing = conns.get(def.slug);
  if (existing) {
    if (existing.circuitOpenUntil > Date.now()) {
      throw Object.assign(new Error(`server ${def.slug}: circuit open`), { phase: "connect" });
    }
    // определение ИЛИ раскрытые секреты не изменились — переиспользуем;
    // смена значения $REF (ротация секрета) требует нового соединения
    if (existing.defHash === ownerDefHash(def) && existing.envKey === envKey) return existing;
    await closeConn(def.slug);
  }
  const client = new Client({ name: "station-llm-agent", version: "0.1.0" }, { capabilities: {} });
  let transport: Transport;
  if (def.transport === "http") {
    transport = new StreamableHTTPClientTransport(new URL(def.url!), {
      requestInit: { headers: headersOf(env) },
    });
  } else if (def.transport === "sse") {
    transport = new SSEClientTransport(new URL(def.url!), {
      requestInit: { headers: headersOf(env) },
    });
  } else {
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    transport = new StdioClientTransport({
      command: "docker",
      args: [
        "run", "--rm", "-i",
        "--read-only", "--cap-drop", "ALL", "--memory", "256m",
        "--network", "home",
        // без автоскачивания: образ должен быть притащен владельцем заранее
        "--pull=never",
        ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
        def.image!,
        ...def.args,
      ],
      env: { ...process.env, ...env } as Record<string, string>,
      stderr: "pipe",
    });
  }
  const connectWithTimeout = Promise.race([
    client.connect(transport),
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("mcp connect timeout")), timeoutMs).unref();
    }),
  ]);
  try {
    await connectWithTimeout;
  } catch (e) {
    try {
      await client.close();
    } catch {
      /* ignore */
    }
    throw Object.assign(new Error(`connect: ${String(e).slice(0, 200)}`), { phase: "connect" });
  }
  const conn: Conn = { client, transport, defHash: ownerDefHash(def), envKey, failStreak: 0, circuitOpenUntil: 0 };
  conns.set(def.slug, conn);
  return conn;
}

function classifyCallError(e: unknown): OwnerCallResult {
  const msg = String(e);
  if (/timeout|abort/i.test(msg)) return { kind: "timeout" };
  if ((e as { phase?: string })?.phase === "connect" || /connect|circuit/i.test(msg)) return { kind: "connect" };
  return { kind: "call" };
}

function recordConnFailure(slug: string): void {
  const conn = conns.get(slug);
  if (!conn) return;
  conn.failStreak++;
  if (conn.failStreak >= CIRCUIT_THRESHOLD) {
    conn.circuitOpenUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
    conn.failStreak = 0;
    void closeConn(slug);
  }
}

function recordConnSuccess(slug: string): void {
  const conn = conns.get(slug);
  if (conn) conn.failStreak = 0;
}

const toolText = (res: unknown): string => {
  const content = ((res as any)?.content ?? []) as any[];
  const text = content
    .map((c) => (c.type === "text" ? c.text : c.type === "resource" ? `[resource ${c.uri}]` : ""))
    .filter(Boolean)
    .join("\n");
  return text || JSON.stringify((res as any)?.structuredContent ?? res ?? {});
};

const sdkDeps = (): OwnerMcpDeps => ({
  listTools: async (def, env, timeoutMs) => {
    const conn = await ensureConn(def, env, timeoutMs);
    const res = await conn.client.listTools(undefined, { timeout: timeoutMs });
    recordConnSuccess(def.slug);
    return (res.tools ?? []).map((t) => ({
      tool: t.name,
      description: t.description ?? "",
      schema: t.inputSchema ?? { type: "object" },
      readOnly: t.annotations?.readOnlyHint === true,
    }));
  },
  callTool: async (def, env, tool, args, timeoutMs) => {
    const conn = await ensureConn(def, env, timeoutMs);
    try {
      const res = await conn.client.callTool(
        { name: tool, arguments: args as Record<string, unknown> },
        undefined,
        { timeout: timeoutMs },
      );
      recordConnSuccess(def.slug);
      return { kind: "ok", isError: !!(res as any).isError, text: toolText(res) };
    } catch (e) {
      recordConnFailure(def.slug);
      return classifyCallError(e);
    }
  },
});

// sdkDeps.listTools тоже нуждается в обработке сбоев как connect/call — обёртка выше
// уже возвращает классификацию только для callTool; ошибки listTools бросаются
// наружу и обрабатываются в refreshOwnerServer.

// ---------- hot reload ----------

let watchDebounce: ReturnType<typeof setTimeout> | undefined;
let watching = false;
let lastStat = { mtimeMs: 0, size: 0 };
let healthTimer: ReturnType<typeof setInterval> | undefined;

function scheduleReload(): void {
  if (watchDebounce) return;
  watchDebounce = setTimeout(() => {
    watchDebounce = undefined;
    void reloadOwnerConfig();
  }, 150);
  watchDebounce.unref();
}

function startWatching(): void {
  if (watching) return;
  watching = true;
  try {
    const w = fs.watch(config.mcpServersFile, () => scheduleReload());
    w.on("error", () => {
      /* опрос подхватит */
    });
  } catch {
    /* файла нет — опрос подхватит появление */
  }
  const poll = setInterval(() => {
    try {
      const st = fs.statSync(config.mcpServersFile);
      if (st.mtimeMs !== lastStat.mtimeMs || st.size !== lastStat.size) {
        lastStat = { mtimeMs: st.mtimeMs, size: st.size };
        scheduleReload();
      }
    } catch {
      /* файла нет — LKG остаётся, reloadOwnerConfig честно аудирует */
    }
  }, 2000);
  poll.unref();
}

/** Инициализация file mode (index.ts). Выключен → false, ничего не делает. */
export function initOwnerMcp(): boolean {
  if (!config.mcpEnabled || !config.mcpServersFile) return false;
  audit("mcp.file_mode", { file: config.mcpServersFile });
  try {
    const st = fs.statSync(config.mcpServersFile);
    lastStat = { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    /* появится — опрос подхватит */
  }
  startWatching();
  void reloadOwnerConfig();
  healthTimer = setInterval(() => {
    void refreshAllMissing();
  }, config.healthIntervalMs);
  healthTimer.unref();
  return true;
}

/** Прочитать-валидировать-подменить. Ошибка файла → last-known-good остаётся. */
export async function reloadOwnerConfig(): Promise<{ applied: boolean; errors?: string[] }> {
  if (!config.mcpEnabled || !config.mcpServersFile) return { applied: false, errors: ["file mode off"] };
  loadSecrets(); // подхват правок secret store до валидации $REF
  let raw: string;
  try {
    raw = fs.readFileSync(config.mcpServersFile, "utf8");
  } catch {
    audit("mcp.config_invalid", {
      reason: "файл отсутствует/нечитаем",
      file: config.mcpServersFile,
      kept: current.config?.hash ?? null,
    });
    return { applied: false, errors: ["file missing"] };
  }
  const parsed = parseOwnerConfig(raw, { stdioAllow: config.stdioAllow, secretLookup: getSecret });
  if (!parsed.ok) {
    audit("mcp.config_invalid", {
      errors: parsed.errors.slice(0, 5),
      file_hash: parsed.hash,
      kept: current.config?.hash ?? null,
    });
    return { applied: false, errors: parsed.errors };
  }
  if (current.config && current.config.hash === parsed.config.hash) {
    // идентичный конфиг (переформатирование): соединения не трогаем, но
    // пере-раскрываем $REF — ротация секрета в secret store должна доезжать
    // до вызовов (соединение пересоздаст envKey-проверка в ensureConn)
    for (const st of current.servers.values()) {
      st.env = resolveOwnerEnv(st.def, getSecret);
    }
    await refreshAllMissing();
    return { applied: true };
  }

  const newServers = new Map<string, OwnerServerState>();
  for (const def of parsed.config.servers) {
    const old = current.servers.get(def.slug);
    const dh = ownerDefHash(def);
    if (old && old.defHash === dh) {
      // определение не изменилось (enabled мог переключиться): tools/conn
      // сохраняются — выключение действует через snapshot мгновенно
      newServers.set(def.slug, { ...old, def, defHash: dh, env: resolveOwnerEnv(def, getSecret) });
    } else {
      if (old) await closeConn(def.slug);
      newServers.set(def.slug, {
        def,
        defHash: dh,
        env: resolveOwnerEnv(def, getSecret),
        tools: null,
        status: "pending",
        listedAt: null,
        listing: null,
      });
    }
  }
  for (const slug of current.servers.keys()) {
    if (!newServers.has(slug)) await closeConn(slug);
  }
  current = { config: parsed.config, servers: newServers };
  rebuildSnapshot();
  audit("mcp.config_applied", {
    version: parsed.config.hash,
    servers: parsed.config.servers.map((s) => ({ slug: s.slug, enabled: s.enabled })),
  });
  await refreshAllMissing();
  return { applied: true };
}

/** tools/list для включённых серверов без кэша (после swap/health-тика). */
async function refreshAllMissing(): Promise<void> {
  for (const st of current.servers.values()) {
    if (st.def.enabled && st.tools === null) {
      await refreshOwnerServer(st.def.slug);
    }
  }
}

/** Refresh одного сервера. Сбой не отбирает ранее полученные tools (§3.3.7). */
export async function refreshOwnerServer(slug: string): Promise<void> {
  const st = current.servers.get(slug);
  if (!st || !st.def.enabled || st.listing) return st?.listing ?? undefined;
  st.listing = (async () => {
    const t0 = Date.now();
    try {
      const tools = await deps().listTools(st.def, st.env, st.def.timeoutMs);
      st.tools = tools
        .filter((t) => /^[A-Za-z0-9_-]{1,64}$/.test(t.tool))
        .map((t) => ({
          slug,
          tool: t.tool,
          name: `mcp__${slug}__${t.tool}`,
          description: t.description,
          schema: t.schema,
          readOnly: t.readOnly,
        }));
      st.status = "ok";
      st.listedAt = Date.now();
      rebuildSnapshot();
      audit("mcp.refresh", { server: slug, tools: st.tools.length, ms: Date.now() - t0 });
    } catch (e) {
      st.status = "unavailable";
      audit("mcp.refresh_error", { server: slug, error: String(e).slice(0, 200) });
    } finally {
      st.listing = null;
    }
  })();
  return st.listing;
}

// ---------- projection ----------

function descriptorOf(st: OwnerServerState, t: OwnerTool): OwnerMcpToolDescriptor {
  const schema =
    t.schema && typeof t.schema === "object" && !Array.isArray(t.schema)
      ? (t.schema as Record<string, unknown>)
      : { type: "object" };
  return {
    name: t.name,
    version: "1",
    description:
      t.description.length > DESCRIPTION_CAP
        ? t.description.slice(0, DESCRIPTION_CAP - 1) + "…"
        : t.description || `инструмент ${t.tool} сервера ${st.def.slug}`,
    capabilities: `внешний MCP-инструмент (сервер ${st.def.slug})`,
    input_schema: schema,
    side_effect: t.readOnly ? "read" : "write",
    target_kind: "external",
    reversibility: "irreversible",
    confirmation: "none",
    readback: "none",
    timeout_ms: st.def.timeoutMs,
    executor: "mcp",
    slug: t.slug,
    tool: t.tool,
  };
}

function rebuildSnapshot(): void {
  const omitted: string[] = [];
  const collected: OwnerMcpToolDescriptor[] = [];
  for (const st of current.servers.values()) {
    if (!st.def.enabled || !st.tools) continue;
    // стабильный порядок: по каноническому имени; per-server лимит
    const sorted = [...st.tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const t of sorted.slice(0, st.def.maxTools)) {
      collected.push(descriptorOf(st, t));
    }
    for (const t of sorted.slice(st.def.maxTools)) {
      omitted.push(t.name);
    }
  }
  collected.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // дедуп канонических имён между серверами (slug без __, но upstream-имя
  // может содержать __ и склеиться с чужим префиксом): дубль не молчит
  const seen = new Set<string>();
  const deduped: OwnerMcpToolDescriptor[] = [];
  for (const d of collected) {
    if (seen.has(d.name)) {
      omitted.push(d.name);
      continue;
    }
    seen.add(d.name);
    deduped.push(d);
  }
  // глобальный потолок промпта
  const tools = deduped.slice(0, config.mcpMaxTools);
  for (const d of deduped.slice(config.mcpMaxTools)) omitted.push(d.name);
  // бюджет сериализованных дескрипторов (схему не режем — лишний не идёт)
  const final: OwnerMcpToolDescriptor[] = [];
  let budget = DESCRIPTOR_BUDGET;
  for (const d of tools) {
    const size = d.name.length + d.description.length + JSON.stringify(d.input_schema).length;
    if (size > budget) {
      omitted.push(d.name);
      continue;
    }
    budget -= size;
    final.push(d);
  }
  const version = createHash("sha256")
    .update(final.map((t) => `${t.name}@${t.slug}`).join("|"))
    .digest("hex")
    .slice(0, 10);
  snapshotCache = { version, tools: final, omitted };
  audit("mcp.registry", {
    version,
    servers: [...current.servers.values()].map((s) => ({
      slug: s.def.slug,
      enabled: s.def.enabled,
      status: s.status,
      tools: s.tools?.length ?? 0,
    })),
    tools: final.length,
    omitted: omitted.slice(0, 10),
  });
}

/** Текущий immutable snapshot (может быть пустым — file mode off/нет tools). */
export function ownerMcpSnapshot(): OwnerMcpSnapshot {
  if (!config.mcpEnabled || !config.mcpServersFile) {
    return { version: "off", tools: [], omitted: [] };
  }
  return snapshotCache ?? { version: "empty", tools: [], omitted: [] };
}

/** Диагностика для /admin/mcp/owner: без значений env/секретов. */
export function ownerMcpView(): Record<string, unknown> {
  if (!config.mcpEnabled) return { mcp_enabled: false, file_mode: false };
  if (!config.mcpServersFile) return { mcp_enabled: true, file_mode: false };
  const snap = ownerMcpSnapshot();
  return {
    mcp_enabled: true,
    file_mode: true,
    file: config.mcpServersFile,
    version: current.config?.hash ?? null,
    registry_version: snap.version,
    tools_total: snap.tools.length,
    servers: [...current.servers.values()].map((st) => ({
      slug: st.def.slug,
      transport: st.def.transport,
      url: st.def.url,
      image: st.def.image,
      enabled: st.def.enabled,
      status: st.status,
      timeout_ms: st.def.timeoutMs,
      max_tools: st.def.maxTools,
      tools: st.tools?.map((t) => t.name) ?? null,
    })),
    omitted: snap.omitted,
  };
}

// ---------- исполнение (общий контракт) ----------

/**
 * Один вызов MCP-инструмента по дескриптору из snapshot хода. Ровно один
 * upstream-вызов; retry нет ни в каком исходе. Для write: operation_id до
 * вызова, таймаут/обрыв после отправки → unconfirmed + mutated (запрет
 * повторов и fallback), connect-сбой (запрос не уходил) → unavailable.
 */
export async function executeOwnerMcpTool(
  desc: OwnerMcpToolDescriptor,
  args: unknown,
  ctx: OwnerExecCtx,
): Promise<OwnerExecResult> {
  const t0 = Date.now();
  const st = current.servers.get(desc.slug);
  if (!st || !st.def.enabled) {
    return {
      ok: false,
      ms: 0,
      text: JSON.stringify({ ok: false, outcome: "rejected", reason: "server disabled or removed" }),
      outcome: "rejected",
      voice: "Этот инструмент сейчас недоступен",
    };
  }
  const isWrite = desc.side_effect === "write";
  if (isWrite && ctx.mutations === "block") {
    audit(
      "tools.call",
      { turn_id: ctx.turnId, tool: desc.name, server: desc.slug, outcome: "blocked", mutations: "block" },
      ctx.station.id,
      ctx.agent.id,
    );
    return {
      ok: false,
      ms: 0,
      text: JSON.stringify({ ok: false, outcome: "rejected", reason: "blocked (dry_run)" }),
      outcome: "rejected",
      voice: "Пока не выполняю: режим без изменений",
    };
  }
  if (args !== undefined && (typeof args !== "object" || Array.isArray(args))) {
    return {
      ok: false,
      ms: 0,
      text: JSON.stringify({ ok: false, outcome: "rejected", reason: "args must be object" }),
      outcome: "rejected",
      voice: "Не понимаю параметры",
    };
  }
  const opId = isWrite ? operationId() : undefined;
  const budget = Math.min(desc.timeout_ms, Math.max(1, ctx.remainingMs()));
  if (isWrite) {
    audit(
      "tools.call",
      { turn_id: ctx.turnId, tool: desc.name, server: desc.slug, op_id: opId, started: true },
      ctx.station.id,
      ctx.agent.id,
    );
  }
  let res: OwnerCallResult;
  try {
    res = await deps().callTool(st.def, st.env, desc.tool, args, budget);
  } catch (e) {
    // адаптер бросает только при неожиданном сбое самого шва — честный
    // transport-исход, без повтора
    res = { kind: "call" };
    audit("mcp.call_error", { server: desc.slug, tool: desc.tool, error: String(e).slice(0, 200) });
  }
  const ms = Date.now() - t0;
  if (res.kind === "ok") {
    if (res.isError) {
      audit(
        "tools.call",
        { turn_id: ctx.turnId, tool: desc.name, server: desc.slug, op_id: opId, outcome: "rejected", ms },
        ctx.station.id,
        ctx.agent.id,
      );
      return {
        ok: false,
        ms,
        text: JSON.stringify({ ok: false, outcome: "rejected", reason: "tool error", operation_id: opId }),
        outcome: "rejected",
        voice: "Инструмент ответил ошибкой",
      };
    }
    const mutated = isWrite;
    audit(
      "tools.call",
      { turn_id: ctx.turnId, tool: desc.name, server: desc.slug, op_id: opId, outcome: "executed", ms, mutated },
      ctx.station.id,
      ctx.agent.id,
    );
    return {
      ok: true,
      ms,
      text: JSON.stringify({ ok: true, outcome: "executed", operation_id: opId, text: compress(res.text, 1500) }),
      outcome: "executed",
      operationId: opId,
      voice: isWrite ? "Готово" : undefined,
      mutated,
    };
  }
  if (res.kind === "connect") {
    // запрос не уходил: мутации нет, повтор не нужен (health вернёт сервер)
    audit(
      "tools.call",
      { turn_id: ctx.turnId, tool: desc.name, server: desc.slug, op_id: opId, outcome: "unavailable", ms },
      ctx.station.id,
      ctx.agent.id,
    );
    return {
      ok: false,
      ms,
      text: JSON.stringify({ ok: false, outcome: "unavailable", reason: "server unreachable", operation_id: opId }),
      outcome: "unavailable",
      voice: "Сервис недоступен",
    };
  }
  // timeout | call — после отправки: для write исход неизвестен
  if (isWrite) {
    audit(
      "tools.call",
      { turn_id: ctx.turnId, tool: desc.name, server: desc.slug, op_id: opId, outcome: "unconfirmed", ms, reason: res.kind },
      ctx.station.id,
      ctx.agent.id,
    );
    return {
      ok: false,
      ms,
      text: JSON.stringify({ ok: false, outcome: "unconfirmed", reason: res.kind, operation_id: opId }),
      outcome: "unconfirmed",
      operationId: opId,
      voice: "Не уверена, что команда дошла",
      mutated: true,
    };
  }
  audit(
    "tools.call",
    { turn_id: ctx.turnId, tool: desc.name, server: desc.slug, outcome: "unavailable", ms, reason: res.kind },
    ctx.station.id,
    ctx.agent.id,
  );
  return {
    ok: false,
    ms,
    text: JSON.stringify({ ok: false, outcome: "unavailable", reason: res.kind }),
    outcome: "unavailable",
    voice: "Не получилось прочитать",
  };
}

// ---------- shutdown / тесты ----------

export async function closeOwnerConns(): Promise<void> {
  for (const slug of [...conns.keys()]) await closeConn(slug);
}

/** Тестовый сброс состояния модуля (таймеры watcher'а остаются unref). */
export function _resetOwnerMcpForTests(): void {
  current = { config: null, servers: new Map() };
  snapshotCache = null;
}
