import { config } from '../config.js';
import type { StationRow } from '../db.js';
import { voiceClean } from '../loop/voice.js';
import { openClawChat } from './client.js';
import { sharedVoiceChat } from './shared-chat.js';

/** Native Gateway turn: no app-side tool executor or replay of bridge history. */
export async function runNativeGeneral(station: StationRow, text: string, remaining: () => number, signal?: AbortSignal) {
  if (!config.openClawEnabled || !config.openClawBaseUrl || !config.openClawToken || remaining() <= 0 || signal?.aborted || !text.trim() || /^\s*\//u.test(text)) return null;
  // Gateway-native tools are not under the client-side mutation gate.
  if (!['off', 'live'].includes(station.alfred_mode)) return null;
  const target = config.openClawAgentTargetGeneral || 'openclaw/general';
  if (!config.openClawSharedAgent && target !== 'openclaw/general') return null;
  const r = config.openClawSharedAgent
    ? await sharedVoiceChat(station.device, text, remaining, signal)
    : await openClawChat({ agentTarget: target, timeoutMs: remaining(), signal, messages: [{ role: 'user', content: text }] });
  if (!r.ok || r.finishReason === 'tool_calls' || r.toolCalls?.length) return null;
  return voiceClean(r.content, 600) || null;
}
