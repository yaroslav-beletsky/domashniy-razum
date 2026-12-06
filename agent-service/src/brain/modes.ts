// Режимы разговорного мозга станции. Меняется на станцию (stations.brain),
// default 'legacy' — прежний путь (loop/runner.ts) остаётся рабочим и
// переключаемым в обе стороны одной строкой конфига/SQL.
// 'openclaw' — Gateway как conversational runtime (см. handoff
// openclaw-control-plane.md). Глобальный выключатель — OPENCLAW_ENABLED.
export const BRAIN_MODES = ["legacy", "openclaw"] as const;
export type BrainMode = (typeof BRAIN_MODES)[number];

export function isBrainMode(v: unknown): v is BrainMode {
  return typeof v === "string" && (BRAIN_MODES as readonly string[]).includes(v);
}
