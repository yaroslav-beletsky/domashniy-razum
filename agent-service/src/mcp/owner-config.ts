/**
 * Файловый конфиг MCP-серверов владельца (ЭТАП 2 lanes-mcp, §3.1–3.2):
 * при включённом file mode канонический источник серверов — файл владельца
 * (стандартно secrets/agent/mcp-servers.yaml, путь задаётся MCP_SERVERS_FILE;
 * пусто — file mode выключен, действует прежний DB/admin-режим).
 * Этот модуль — только парсинг/строгая валидация/хэш; hot reload и runtime —
 * mcp/owner-registry.ts.
 *
 * Поля сервера: slug (имя), transport (stdio/http/sse), url либо image+args,
 * env, enabled, max_tools (лимит инструментов), timeout_ms.
 *
 * Политика по умолчанию (§3.2): ни один сервер не включён (enabled:false);
 * что видит модель — дополнительно решает каталог агента (agents.
 * tools_enabled: поимённо или `*`).
 *
 * Секреты в файле запрещены: значения env — либо "$REF" (имя в
 * secrets/agent/mcp.env, режим 0600), либо несекретный литерал (например
 * путь). URL с userinfo или query отклоняет весь кандидат. stdio — docker-
 * образ из MCP_STDIO_ALLOW; автоскачивания нет (docker run --pull=never в
 * owner-registry). Ошибка валидации отклоняет КОНФИГ целиком — рабочий
 * набор (last-known-good) не затрагивается.
 */
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { config } from "../config.js";

export const MCP_OWNER_CONFIG_VERSION = 1;

export interface McpOwnerServerDef {
  slug: string;
  transport: "http" | "sse" | "stdio";
  /** http/sse: URL без userinfo/query. stdio: null. */
  url: string | null;
  /** stdio: docker-образ из MCP_STDIO_ALLOW. http/sse: null. */
  image: string | null;
  /** stdio: аргументы контейнера. */
  args: string[];
  /** Значения как в файле: "$REF" (имя в secret store) либо литерал.
   *  Ключи — имена env-переменных (stdio) или заголовков (http/sse). */
  env: Record<string, string>;
  enabled: boolean;
  timeoutMs: number;
  maxTools: number;
}

export interface McpOwnerConfig {
  version: number;
  servers: McpOwnerServerDef[];
  /** Content-hash нормализованного конфига. Значения секретов не входят:
   *  env хэшируется в исходной "$REF"-форме, не раскрытым значением. */
  hash: string;
}

export type OwnerConfigParse =
  | { ok: true; config: McpOwnerConfig }
  | { ok: false; errors: string[]; hash: string };

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,38}$/;
const HEADER_NAME_RE = /^[A-Za-z-]+$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVER_FIELDS = new Set([
  "slug", "transport", "url", "image", "args", "env", "enabled", "timeout_ms", "max_tools",
]);

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

/** Стабильный идентификатор определения сервера (без enabled: включение/
 *  выключение не рвёт tools-кэш и соединения). Секреты не входят. */
export function ownerDefHash(def: McpOwnerServerDef): string {
  return sha(
    JSON.stringify({
      slug: def.slug,
      transport: def.transport,
      url: def.url,
      image: def.image,
      args: def.args,
      env: def.env,
      timeout_ms: def.timeoutMs,
      max_tools: def.maxTools,
    }),
  );
}

/** Раскрытие "$REF" через secret store. Несекретные литералы — как есть. */
export function resolveOwnerEnv(
  def: McpOwnerServerDef,
  secretLookup: (ref: string) => string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(def.env)) {
    if (v.startsWith("$")) {
      const val = secretLookup(v.slice(1));
      if (val !== undefined) out[k] = val;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function checkUrl(u: unknown, errors: string[], path: string): string | null {
  if (typeof u !== "string" || !u) {
    errors.push(`${path}.url: обязателен для http/sse`);
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    errors.push(`${path}.url: не парсится`);
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    errors.push(`${path}.url: только http/https`);
    return null;
  }
  if (parsed.username || parsed.password) {
    errors.push(`${path}.url: userinfo запрещён — секреты через env/$REF`);
    return null;
  }
  if (parsed.search) {
    errors.push(`${path}.url: query-параметры запрещены (токен в URL)`);
    return null;
  }
  return u;
}

function checkEnvMap(
  env: unknown,
  transport: string,
  errors: string[],
  path: string,
  secretLookup: ((ref: string) => string | undefined) | undefined,
): Record<string, string> | null {
  if (env === undefined || env === null) return {};
  if (typeof env !== "object" || Array.isArray(env)) {
    errors.push(`${path}.env: должен быть map`);
    return null;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    const nameOk = transport === "stdio" ? ENV_NAME_RE.test(k) : HEADER_NAME_RE.test(k);
    if (!nameOk) {
      errors.push(
        `${path}.env.${k}: имя не проходит проверку (${transport === "stdio" ? "env-переменная" : "заголовок"})`,
      );
      continue;
    }
    if (typeof v !== "string" || v.length === 0 || v.length > 500 || /[\r\n]/.test(v)) {
      errors.push(`${path}.env.${k}: значение — строка 1..500 без переводов строк`);
      continue;
    }
    if (v.startsWith("$")) {
      const ref = v.slice(1);
      if (!ref) {
        errors.push(`${path}.env.${k}: пустой $REF`);
        continue;
      }
      if (secretLookup && secretLookup(ref) === undefined) {
        errors.push(`${path}.env.${k}: $REF «${ref}» не найден в secret store (${config.secretsFile})`);
      }
    }
    out[k] = v;
  }
  return out;
}

/**
 * Строгий парсинг YAML-конфига. Любая ошибка отклоняет весь кандидат
 * (caller сохраняет last-known-good); errors — для аудита и диагностики.
 */
export function parseOwnerConfig(
  raw: string,
  opts: { stdioAllow: string[]; secretLookup?: (ref: string) => string | undefined },
): OwnerConfigParse {
  const fileHash = sha(raw);
  const errors: string[] = [];
  let doc: unknown;
  try {
    doc = parseYaml(raw);
  } catch (e) {
    return { ok: false, errors: [`YAML не парсится: ${String(e).slice(0, 200)}`], hash: fileHash };
  }
  if (doc === null || doc === undefined) doc = {};
  if (typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, errors: ["корень должен быть map"], hash: fileHash };
  }
  const root = doc as Record<string, unknown>;
  for (const k of Object.keys(root)) {
    if (!["version", "defaults", "servers"].includes(k)) errors.push(`неизвестное поле: ${k}`);
  }
  if (root.version !== MCP_OWNER_CONFIG_VERSION) {
    errors.push(`version: ожидается ${MCP_OWNER_CONFIG_VERSION} (получено ${JSON.stringify(root.version)})`);
  }

  const readInt = (v: unknown, min: number, max: number, fb: number, path: string): number => {
    if (v === undefined || v === null) return fb;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      errors.push(`${path}: целое ${min}..${max}`);
      return fb;
    }
    return v;
  };

  let defTimeout = 2500;
  let defMaxTools = 20;
  if (root.defaults !== undefined && root.defaults !== null) {
    if (typeof root.defaults !== "object" || Array.isArray(root.defaults)) {
      errors.push("defaults: должен быть map");
    } else {
      const d = root.defaults as Record<string, unknown>;
      for (const k of Object.keys(d)) {
        if (k !== "timeout_ms" && k !== "max_tools") errors.push(`defaults.${k}: неизвестное поле`);
      }
      defTimeout = readInt(d.timeout_ms, 200, 30000, defTimeout, "defaults.timeout_ms");
      defMaxTools = readInt(d.max_tools, 1, 50, defMaxTools, "defaults.max_tools");
    }
  }

  let serversRaw: unknown = root.servers ?? [];
  if (serversRaw === null) serversRaw = [];
  if (!Array.isArray(serversRaw)) {
    errors.push("servers: должен быть списком");
    serversRaw = [];
  }

  const defs: McpOwnerServerDef[] = [];
  const seenSlugs = new Set<string>();
  (serversRaw as unknown[]).forEach((raw, i) => {
    const path = `servers[${i}]`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      errors.push(`${path}: должен быть map`);
      return;
    }
    const s = raw as Record<string, unknown>;
    for (const k of Object.keys(s)) {
      if (!SERVER_FIELDS.has(k)) errors.push(`${path}.${k}: неизвестное поле`);
    }
    const slug = typeof s.slug === "string" ? s.slug : "";
    if (!slug || !SLUG_RE.test(slug)) {
      errors.push(`${path}.slug: ascii-slug вида [a-z0-9][a-z0-9-]{0,38}`);
    } else if (seenSlugs.has(slug)) {
      errors.push(`${path}.slug: дубликат «${slug}»`);
    } else {
      seenSlugs.add(slug);
    }
    const transport = typeof s.transport === "string" ? s.transport : "";
    if (transport !== "http" && transport !== "sse" && transport !== "stdio") {
      errors.push(`${path}.transport: http | sse | stdio`);
    }
    let url: string | null = null;
    let image: string | null = null;
    const args: string[] = [];
    if (transport === "http" || transport === "sse") {
      url = checkUrl(s.url, errors, path);
      if (s.image !== undefined) errors.push(`${path}.image: не используется с ${transport}`);
    } else if (transport === "stdio") {
      image = typeof s.image === "string" ? s.image : null;
      if (!image) {
        errors.push(`${path}.image: обязателен для stdio`);
      } else if (opts.stdioAllow.length === 0 || !opts.stdioAllow.includes(image)) {
        errors.push(`${path}.image: «${image}» нет в MCP_STDIO_ALLOW`);
      }
      if (s.url !== undefined) errors.push(`${path}.url: не используется со stdio`);
      const rawArgs = s.args ?? [];
      if (
        !Array.isArray(rawArgs) ||
        rawArgs.some((a) => typeof a !== "string" || a.length > 200 || /[\r\n]/.test(String(a)))
      ) {
        errors.push(`${path}.args: массив строк ≤200 без переводов строк`);
      } else {
        args.push(...(rawArgs as string[]));
      }
    }
    const env = checkEnvMap(s.env, transport, errors, path, opts.secretLookup) ?? {};
    const enabledRaw = s.enabled === undefined ? false : s.enabled;
    if (typeof enabledRaw !== "boolean") {
      errors.push(`${path}.enabled: boolean (по умолчанию false)`);
    }
    const timeoutMs = readInt(s.timeout_ms, 200, 30000, defTimeout, `${path}.timeout_ms`);
    const maxTools = readInt(s.max_tools, 1, 50, defMaxTools, `${path}.max_tools`);
    defs.push({
      slug,
      transport: transport === "http" || transport === "sse" || transport === "stdio" ? transport : "http",
      url,
      image,
      args,
      env,
      enabled: enabledRaw === true,
      timeoutMs,
      maxTools,
    });
  });

  if (errors.length > 0) {
    return { ok: false, errors: errors.slice(0, 20), hash: fileHash };
  }
  const full = { version: MCP_OWNER_CONFIG_VERSION, servers: defs };
  return { ok: true, config: { ...full, hash: sha(JSON.stringify(full)) } };
}
