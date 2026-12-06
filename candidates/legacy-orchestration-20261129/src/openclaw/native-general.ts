import { config } from '../config.js';
import { audit, type AgentRow, type StationRow } from '../db.js';
import type { ChatMessage } from '../llm/litellm.js';
import type { BrainTurn } from '../loop/brain.js';
import { FINAL_RESERVE_MS, HARD_VOICE_DEADLINE_MS } from '../loop/runner.js';
import { voiceClean } from '../loop/voice.js';
import { openClawChat } from './client.js';

// Use the existing gateway and its owner-managed native MCP. This path never
// constructs a station tool registry and cannot execute returned client tools.
export async function runNativeGeneral(opts: { agent: AgentRow; station: StationRow; messages: ChatMessage[]; turnStartedAt: number }): Promise<BrainTurn> {
  const t0 = Date.now();
  const fail = (reason: string): BrainTurn => ({ ok: false, reason, msTotal: Date.now() - t0, finish: 'error', brain: 'openclaw' });
  if (!config.openClawEnabled || !config.openClawBaseUrl || !config.openClawToken) return fail('openclaw disabled');
  const target = config.openClawAgentTargetGeneral || 'openclaw/general';
  if (target !== 'openclaw/general') return fail('unexpected native general target');
  const timeoutMs = Math.min(opts.agent.budget_ms, HARD_VOICE_DEADLINE_MS) - FINAL_RESERVE_MS - (t0 - opts.turnStartedAt);
  if (timeoutMs < 1) return fail('native deadline');
  const history = opts.messages.filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-Math.max(1, opts.agent.memory_turns * 2 + 1)).map(m => ({ role: m.role, content: m.content }));
  const r = await openClawChat({ agentTarget: target, timeoutMs, rejectClientTools: true, messages: [
    { role: 'system', content: '[station-lane: general] Управление домом выполняет только Альфред.' }, ...history,
  ] });
  if (!r.ok) return fail('native gateway failed or returned client tools');
  const content = voiceClean(r.content, 600);
  if (!content) return fail('empty native reply');
  audit('brain.openclaw', { ok: true, native: true, ms: Date.now() - t0 }, opts.station.id, opts.agent.id);
  return { ok: true, content, msTotal: Date.now() - t0, finish: 'answer', brain: 'openclaw' };
}
// СВЕРКА 06.12.2026: сверен полностью — только типы; rejectClientTools:true, general-target и фильтр истории совпадают с dist-old/native-general.
