import http from "node:http";
import path from "node:path";

export async function panelRequest(method: "GET" | "POST", route: string, timeoutMs: number, payload?: Record<string, unknown>) {
  const started = Date.now();
  const socketPath = process.env.PANEL_SERVICE_SOCKET;
  const secret = process.env.PANEL_SERVICE_SECRET?.trim();
  if (!socketPath || !path.isAbsolute(socketPath) || !secret) return { status: 503, body: { ok: false, error: "сервисный канал панели не настроен" }, ms: 0 };
  const data = payload === undefined ? undefined : JSON.stringify(payload);
  return new Promise<{ status: number; body: any; ms: number }>((resolve) => {
    const done = (status: number, body: unknown) => resolve({ status, body, ms: Date.now() - started });
    const request = http.request({ socketPath, path: route, method, agent: false,
      signal: AbortSignal.timeout(Math.max(300, timeoutMs)),
      headers: { Authorization: `Bearer ${secret}`, ...(data === undefined ? {} : {
        "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data),
      }) },
    }, (re) => {
      let raw = "";
      re.setEncoding("utf8");
      re.on("data", (part) => { raw += part; if (raw.length > 1024 * 1024) re.destroy(); });
      re.on("error", unavailable);
      re.on("close", () => { if (!re.complete) unavailable(); });
      re.on("end", () => {
        let body = {};
        try { body = JSON.parse(raw); } catch { /* not JSON */ }
        done(re.statusCode ?? 502, body);
      });
    });
    const unavailable = () => done(502, { ok: false, error: "сервисный канал панели не ответил" });
    request.on("error", unavailable);
    request.end(data);
  });
}
