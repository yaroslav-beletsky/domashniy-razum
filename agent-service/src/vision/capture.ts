import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { posix, join } from "node:path";

export const GATEWAY_OUTBOX = "/home/node/.openclaw/media/dahua-outbox";
const MAX = 5 * 1024 * 1024;

export function correlatedPath(result: Record<string, unknown>, channel: number): string {
  if (result.isError || !Array.isArray(result.content)) throw new Error("snapshot failed");
  const paths = result.content.flatMap((b) => b?.type === "text" && typeof b.text === "string" ?
    [...b.text.matchAll(/^path=([^\r\n]+)\r?$/gm)].map(m => m[1]) : []);
  const file = posix.basename(paths[0] ?? "");
  if (paths.length !== 1 || paths[0] !== `${GATEWAY_OUTBOX}/${file}` ||
      !new RegExp(`^nvr-ch${channel}-\\d{8}-\\d{6}-[a-f0-9]{8}\\.jpg$`).test(file)) throw new Error("uncorrelated path");
  return paths[0];
}

export async function readSnapshot(outbox: string, file: string, since: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const fd = await open(join(outbox, posix.basename(file)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size < 4 || stat.size > MAX || stat.mtimeMs < since - 1000) throw new Error("invalid JPEG stat");
    const jpeg = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < jpeg.length) {
      signal.throwIfAborted();
      const { bytesRead } = await fd.read(jpeg, total, jpeg.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== stat.size || jpeg[0] !== 255 || jpeg[1] !== 216 || jpeg[2] !== 255 || jpeg[total - 2] !== 255 || jpeg[total - 1] !== 217) throw new Error("invalid JPEG");
    signal.throwIfAborted();
    return jpeg.subarray(0, total);
  } finally { await fd.close(); }
}

export function snapshotClient(url: string, token: string, outbox: string) {
  const endpoint = new URL(url);
  let busy = false;
  return async (channel: number, signal: AbortSignal) => {
    if (busy || !token || !Number.isInteger(channel) || channel < 2 || channel > 8) throw new Error("snapshot unavailable");
    signal.throwIfAborted();
    busy = true;
    const client = new Client({ name: "station-vision", version: "1" });
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: "error" },
      reconnectionOptions: { initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
      fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }),
    });
    try {
      await client.connect(transport, { signal });
      signal.throwIfAborted();
      const since = Date.now();
      const result = await client.callTool({ name: "snapshot_image", arguments: { camera: "nvr", channel } }, undefined, { signal });
      const path = correlatedPath(result, channel);
      return { path, jpeg: await readSnapshot(outbox, path, since, signal) };
    } finally {
      try { await client.close(); } finally { busy = false; }
    }
  };
}
