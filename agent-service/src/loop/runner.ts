import { chat, chatStream, LlmError, type ChatMessage, type ChatResult } from "../llm/litellm.js";
import { config } from "../config.js";
import { voiceSystemPrompt, voiceClean } from "./voice.js";
import { chipValues, renderChips } from "./chips.js";
import { collectTools, type AgentToolSpec } from "../mcp/registry.js";
import { compressRound, dedupKey } from "../mcp/tools.js";
import { audit, getSession, setSession, VOICE_DEFAULT_S, type AgentRow, type StationRow } from "../db.js";
import type { PendingClarification } from "../mcp/cloud-target.js";
import { randomUUID } from 'node:crypto';
import { mutationIntent, hasMutationIntent, isMutation, UNKNOWN_CONTROL, NO_CONTROL, ONE_CONTROL, DRY_RUN_MUTATION, DRY_RUN_NO_CONTROL } from './control.js';
import { notify, recordFallback, redactSecrets, type RunTrace } from '../notify/max.js';
import { FINAL_RESERVE_MS } from '../voice/budget.js';

export interface RunEvents {
  onRound?: (n: number) => void;
  onToolCall?: (e: { name: string; ms: number; ok: boolean }) => void;
  onDelta?: (text: string) => void;
  onFallback?: (from: string, to: string) => void;
}

export interface RunResult {
  content: string;
  msTotal: number;
  rounds: number;
  fallbackUsed: boolean;
  overheadMs: number;
  finish: "answer" | "budget" | "error";
}

const FALLBACK_TEXT = "Сейчас не смогла ответить, попробуй ещё раз чуть позже.";
export const HARD_VOICE_DEADLINE_MS = VOICE_DEFAULT_S * 1000;
export { FINAL_RESERVE_MS };
const TOOL_WATCHDOG_RESERVE_MS = 250;

/** Also bounds integrations which accidentally ignore their AbortSignal. */
async function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('voice deadline exceeded')), Math.max(1, ms));
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

/**
 * Agent tool loop.
 *  - ≤ max_rounds rounds; tool calls within a round run in parallel
 *  - one voice deadline for discovery, all LLM attempts and tools
 *  - tools reserve 2800 ms for synthesis; smart_home waits up to 6500 ms
 *  - tool output compressed: 1500 chars/call, 4000/round
 *  - last round: tool_choice "none"
 *  - dedup of identical (tool, args)
 *  - failed/pending side effects -> final without tools; <1800 ms -> direct tool summary
 *  - LLM failure -> fallback_model -> final without tools
 */
export async function runAgent(opts: {
  agent: AgentRow;
  station: StationRow | null;
  messages: ChatMessage[];
  events?: RunEvents;
  sessionKey?: string;
  voice?: boolean; // default true: voice-clean output
  // 'block' — fail-closed для Alfred dry_run: мутирующие инструменты (по контракту
  // isMutation) НЕ исполняются, модель получает честный stub «не отправлено».
  // Read-only инструменты (list/resolve, datetime, station_status) работают.
  mutations?: 'allow' | 'block'; // default 'allow'
  /** Физический голосовой ingress передаёт неизменный дедлайн хода. */
  voiceDeadlineAt?: number;
  signal?: AbortSignal;
}): Promise<RunResult> {
  const { agent, station, events = {} } = opts;
  const doVoice = opts.voice !== false;
  const mutationsAllowed = opts.mutations !== 'block';
  const noControlText = mutationsAllowed ? NO_CONTROL : DRY_RUN_NO_CONTROL;
  const t0 = Date.now();
  const deadlineAt = opts.voiceDeadlineAt ?? (t0 + Math.min(agent.budget_ms, doVoice ? HARD_VOICE_DEADLINE_MS : Infinity));
  const budget = deadlineAt - t0;
  let rounds = 0;
  let fallbackUsed = false;
  let overheadMs = 0;
  let llmAttempt = 0;
  let forceFinal = false;
  let lastToolText = '';
  let mutationCount = 0;
  let controlEvidence = false;
  let outcome = 'answer';

  const sessionKey = opts.sessionKey ?? (station ? `station:${station.device}` : null);
  const session = sessionKey ? getSession(sessionKey) : {};
  const userText = opts.messages.filter(m => m.role === 'user').at(-1)?.content ?? '';
  const trace: RunTrace = { traceId: randomUUID(), station, agent: agent.slug, userText: String(userText), steps: [], problems: [] };
  const tracedAudit = (event: string, meta: Record<string, unknown>) => audit(event,
    { traceId: trace.traceId, ...meta }, station?.id, agent.id);
  tracedAudit('agent.start', { slug: agent.slug, budgetMs: budget });
  function recordTool(name: string, args: unknown, out: {ok:boolean; ms:number; text:string; clarification?:unknown; pending?:boolean; blocked?:boolean}) {
    trace.steps.push({type:'tool',name,args:redactSecrets(JSON.stringify(args ?? {})),ms:out.ms,result:redactSecrets(out.text),ok:out.ok,clarification:!!out.clarification});
    // blocked (dry_run) — штатная блокировка, не сбой: не в problems, без уведомлений.
    if(!out.ok && !out.clarification && !out.blocked) trace.problems.push({kind:'tool.failed',details:redactSecrets(`${name}: ${out.text}`)});
    tracedAudit('agent.tool', { tool: name, args: redactSecrets(JSON.stringify(args)).slice(0, 500), ms: out.ms,
      ok: out.ok, pending: !!out.pending, clarification: !!out.clarification, blocked: !!out.blocked, result: redactSecrets(out.text).slice(0, 700) });
  }
  // Consume once, including failed selection; an unrelated new command cancels it.
  delete session.pendingClarification;
  if (sessionKey) setSession(sessionKey, session);
  let nextClarification: PendingClarification | undefined;
  let clarificationQuestion = '';
  // Dedup successful calls within this turn, never across voice commands.
  // A failed/pending side effect forces tool-free synthesis instead of a retry.
  const successfulTools = new Map<string, string>();

  const incomingSystem = opts.messages.find((m) => m.role === "system");
  // Чипы {{time}}/{{date}}/{{room}}/{{station_name}}: значения фиксируются на старте
  // запроса и не пересчитываются — все раунды tool-loop и фолбэк видят один промпт.
  let system = voiceSystemPrompt(renderChips(agent.system_prompt, chipValues({ station })));
  if (agent.slug === 'home') system += '\nУмным домом управляет отдельный диспетчер. Не используй управление колонкой вместо управления комнатой.';
  if (incomingSystem?.content && incomingSystem.content !== system) {
    system += `\n\n[контекст моста]\n${incomingSystem.content}`;
  }

  // History: keep last memory_turns*2+1 messages, non-system
  const hist = opts.messages.filter((m) => m.role !== "system").slice(-(agent.memory_turns * 2 + 1));
  const conv: ChatMessage[] = [{ role: "system", content: system }, ...hist];

  const remaining = () => opts.signal?.aborted ? 0 : deadlineAt - Date.now();
  let tools: AgentToolSpec[] = [];
  try { tools = await bounded(collectTools(agent), Math.max(1, remaining() - FINAL_RESERVE_MS)); }
  catch(e) { trace.problems.push({kind:'tool.failed',details:redactSecrets(`Обнаружение инструментов: ${String(e)}`)}); }
  overheadMs = Date.now() - t0;

  async function doCall(model: string, useTools: boolean, streamFinal: boolean, maxTokens: number = agent.max_tokens) {
    const started = Date.now();
    const attempt = ++llmAttempt;
    try {
    if (remaining() <= 50) throw new Error('voice deadline exceeded');
    const callMs = Math.max(1, remaining() - 50);
    const timeoutSignal = AbortSignal.timeout(callMs);
    const base = {
      model,
      messages: conv,
      temperature: 0,
      max_tokens: maxTokens,
      signal: opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal,
    };
    if (!useTools || tools.length === 0) {
      const result = await bounded((streamFinal
        ? chatStream(base, (d) => events.onDelta?.(d))
        : chat(base)), callMs);
      trace.steps.push({type:'llm',name:model,round:attempt,ms:Date.now()-started,result:redactSecrets(result.content || (result.toolCalls.length ? `${result.toolCalls.length} вызовов инструментов` : 'пустой ответ')),ok:!isEmpty(result)});
      tracedAudit('agent.llm', { model, attempt, ms: Date.now()-started, ok: !isEmpty(result), toolCalls: result.toolCalls.length, result: redactSecrets(result.content).slice(0, 700) });
      return result;
    }
    const spec = { ...base, tools: tools.map((t) => ({ type: "function", function: t.function })) };
    const result = await bounded((streamFinal ? chatStream(spec, (d) => events.onDelta?.(d)) : chat(spec)), callMs);
    trace.steps.push({type:'llm',name:model,round:attempt,ms:Date.now()-started,result:redactSecrets(result.content || (result.toolCalls.length ? `${result.toolCalls.length} вызовов инструментов` : 'пустой ответ')),ok:!isEmpty(result)});
    tracedAudit('agent.llm', { model, attempt, ms: Date.now()-started, ok: !isEmpty(result), toolCalls: result.toolCalls.length, result: redactSecrets(result.content).slice(0, 700) });
    return result;
    } catch(e) {
      trace.steps.push({type:'llm',name:model,round:attempt,ms:Date.now()-started,result:redactSecrets(String(e)),ok:false});
      tracedAudit('agent.llm', { model, attempt, ms: Date.now()-started, ok: false, error: redactSecrets(String(e)).slice(0, 500) });
      throw e;
    }
  }

  async function callLlm(primary: string, useTools: boolean, streamFinal: boolean) {
    try {
      return await doCall(primary, useTools, streamFinal);
    } catch (e) {
      if (agent.fallback_model && !fallbackUsed && remaining() >= 1800) {
        fallbackUsed = true;
        events.onFallback?.(primary, agent.fallback_model);
        audit("llm.fallback", {
          from: primary,
          to: agent.fallback_model,
          error: String(e).slice(0, 200),
        }, station?.id, agent.id);
        return doCall(agent.fallback_model, useTools, streamFinal);
      }
      throw e;
    }
  }

  // Защита от тишины: «думающие» модели при temperature=0 тратят max_tokens на reasoning и отдают пустой content
  // (finish=length). Пустой ответ без вызовов инструментов — неуспех: один повтор той же моделью (с увеличенным
  // лимитом токенов — на прежнем лимите результат детерминированно тот же), затем запасная модель.
  const cleanOf = (t: string) => (doVoice ? voiceClean(t) : t.trim());
  const isEmpty = (r: ChatResult) => r.toolCalls.length === 0 && cleanOf(r.content) === "";
  const boosted = Math.min(Math.max(agent.max_tokens * 2, 600), 2000);

  async function tryCall(model: string, useTools: boolean, streamFinal: boolean): Promise<ChatResult | null> {
    if (remaining() < 1800) return null;
    try {
      return await doCall(model, useTools, streamFinal, boosted);
    } catch {
      return null; // ошибка повтора = тоже неуспех, идём дальше по цепочке
    }
  }

  async function callGuarded(useTools: boolean, streamFinal: boolean): Promise<ChatResult> {
    const fbBefore = fallbackUsed;
    const first = await callLlm(agent.model, useTools, streamFinal);
    if (!isEmpty(first)) return first;
    // callLlm мог сам уйти на запасную из-за ошибки — тогда пустой ответ пришёл от неё
    const fromFallback = !fbBefore && fallbackUsed;
    const model = fromFallback ? (agent.fallback_model as string) : agent.model;
    audit("llm.empty", { model, stage: "first" }, station?.id, agent.id);

    const second = await tryCall(model, useTools, streamFinal);
    if (second && !isEmpty(second)) return second;
    audit("llm.empty", { model, stage: "retry" }, station?.id, agent.id);

    if (!fromFallback && agent.fallback_model && remaining() >= 1800) {
      trace.problems.push({kind:'llm.empty',details:`${model}: пустой ответ после повтора, переход на fallback`});
      if (!fbBefore) events.onFallback?.(model, agent.fallback_model);
      fallbackUsed = true;
      const third = await tryCall(agent.fallback_model, useTools, streamFinal);
      if (third && !isEmpty(third)) return third;
      audit("llm.empty", { model: agent.fallback_model, stage: "fallback" }, station?.id, agent.id);
      return third ?? second ?? first;
    }
    return second ?? first;
  }

  let finish: RunResult["finish"] = "answer";
  let content = "";

  try {
    if (tools.length === 0) {
      // Fast path: single LLM call, no tools
      const r = await callGuarded(false, Boolean(events.onDelta));
      content = hasMutationIntent(String(userText)) ? noControlText : r.content;
      if (content === noControlText) outcome = mutationsAllowed ? 'not_sent' : 'dry_run_blocked';
    } else {
      let answered = false;
      for (let round = 1; round <= agent.max_rounds && !answered; round++) {
        if (remaining() < 1200) {
          finish = "budget";
          break;
        }
        rounds = round;
        events.onRound?.(round);
        const isLast = forceFinal || remaining() < 4500 || round === agent.max_rounds;
        const res = await callGuarded(!isLast, false);

        if (!res.toolCalls.length) {
          content = hasMutationIntent(String(userText)) && !controlEvidence ? noControlText : res.content;
          if (content === noControlText) outcome = mutationsAllowed ? 'not_sent' : 'dry_run_blocked';
          answered = true;
          break;
        }
        // A provider may ignore the absent tool schema; never execute such calls.
        if (isLast) { finish = 'budget'; break; }

        // Validate the entire batch BEFORE starting any side effect. One named group or
        // scenario is still one mutation. Identical calls are collapsed by inFlight below.
        const parsedCalls = res.toolCalls.map(tc => {
          let args: any = {};
          try { args = JSON.parse(tc.arguments || '{}'); } catch { /* invalid args fail closed */ }
          return { tc, args };
        });
        const mutationKeys = new Set(parsedCalls.filter(({tc,args}) => isMutation(tc.name,args))
          .map(({tc,args}) => dedupKey(tc.name,args)).filter(key => !successfulTools.has(key)));
        // В dry_run мутации всё равно не исполняются — каждая получит честный stub,
        // поэтому guard «одна мутация за раз» не нужен (и не вводит в заблуждение).
        if (mutationsAllowed && mutationCount + mutationKeys.size > 1) {
          content = mutationCount ? 'Предыдущая команда уже отправлена. Дополнительные команды не отправляю; уточни следующее действие отдельно.' : ONE_CONTROL;
          outcome = mutationCount ? 'partial' : 'not_sent';
          tracedAudit('agent.control_blocked', { reason: 'multiple_mutations', count: mutationKeys.size });
          answered = true; break;
        }
        if (mutationsAllowed) mutationCount += mutationKeys.size;
        conv.push({
          role: "assistant",
          content: res.content || null,
          tool_calls: res.toolCalls.map((tc, i) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments },
            _i: i,
          })),
        });

        const inFlight = new Map<string, Promise<string>>();
        const results = await Promise.all(
          res.toolCalls.map(async (tc) => {
            let args: unknown = {};
            try {
              args = JSON.parse(tc.arguments || "{}");
            } catch {
              args = { _raw: tc.arguments };
            }
            const key = dedupKey(tc.name, args);
            if (successfulTools.has(key)) return { tc, text: successfulTools.get(key)! };
            if (inFlight.has(key)) return { tc, text: await inFlight.get(key)! };
            const pending = (async () => {
            const spec = tools.find((t) => t.function.name === tc.name);
            const started = Date.now();
            let out;
            if (!spec) {
              out = { ok: false, ms: 0, text: `tool ${tc.name} unavailable` };
            } else if (!mutationsAllowed && isMutation(tc.name, args)) {
              // dry_run fail-closed: мутация НЕ исполняется — честный stub модели.
              // controlEvidence не ставим (контроля не было), в dedup-кэш не пишем.
              out = { ok: false, blocked: true, ms: 0, text: DRY_RUN_MUTATION };
              tracedAudit('agent.mutation_blocked', { tool: tc.name, args: redactSecrets(JSON.stringify(args ?? {})).slice(0, 500), source: 'tool_loop' });
            } else {
              try {
                const toolTimeout = Math.min(2500,
                  Math.max(0, remaining() - FINAL_RESERVE_MS));
                if (toolTimeout <= 0) out = { ok: false, ms: 0, text: 'Недостаточно времени; команда не отправлена.' };
                else {
                  if (isMutation(tc.name,args)) controlEvidence = true;
                  out = await bounded(spec.call(args, Math.max(1,toolTimeout - TOOL_WATCHDOG_RESERVE_MS), { station, trace }), toolTimeout);
                }
              } catch (e) {
                tracedAudit('agent.tool_error', { tool: tc.name, error: redactSecrets(String(e)).slice(0,500) });
                out = { ok: false, pending: isMutation(tc.name,args), ms: Date.now() - started,
                  text: isMutation(tc.name,args) ? UNKNOWN_CONTROL : 'Не удалось получить ответ инструмента. Попробуй позже.' };
              }
            }
            events.onToolCall?.({ name: tc.name, ms: out.ms, ok: out.ok });
            recordTool(tc.name,args,out);
            lastToolText = out.text;
            if (/^builtin__station_/.test(tc.name) && (!out.ok || out.pending)) forceFinal = true;
            audit("tool.call", { traceId: trace.traceId, tool: tc.name, ms: out.ms, ok: out.ok }, station?.id, agent.id);
            if (out.clarification) {
              nextClarification = out.clarification;
              // Only an unambiguous explicit action may refine a read-only resolve.
              const intent = mutationIntent(String(userText));
              if (nextClarification.action === 'resolve' && intent && ['on','off','toggle'].includes(intent) &&
                  !nextClarification.candidates.some(c => c.isScenario)) {
                nextClarification = { ...nextClarification, action: intent };
                clarificationQuestion = out.text.replace(/Где выбрать\?$/, `Где ${intent === 'off' ? 'выключить' : intent === 'on' ? 'включить' : intent === 'toggle' ? 'переключить' : intent === 'pause' ? 'поставить на паузу' : 'продолжить'}?`);
              } else clarificationQuestion = out.text;
              outcome = 'clarification';
            } else if (isMutation(tc.name,args)) outcome = out.blocked ? 'dry_run_blocked' : out.pending ? 'pending' : out.ok ? 'confirmed' : 'unconfirmed';
            const text = out.ok || out.clarification ? out.text : `Ошибка инструмента: ${out.text}`;
            if (out.ok) successfulTools.set(key, text);
            return text;
            })();
            inFlight.set(key, pending);
            return { tc, text: await pending };
          })
        );

        if (nextClarification) {
          // A clarification is a final voice answer, never an invitation to retry another target.
          content = clarificationQuestion;
          answered = true;
          break;
        }

        const compressed = compressRound(results.map((r) => r.text));
        results.forEach((r, i) => {
          conv.push({ role: "tool", tool_call_id: r.tc.id, content: compressed[i] });
        });
        lastToolText = results.map(r => r.text).join('; ');
        if (remaining() < 1800) {
          content = lastToolText;
          finish = 'budget';
          answered = true;
          break;
        }
      }

      if (!answered) {
        if (finish !== 'budget') finish = 'budget';
        // budget exhausted or rounds over: final streamed call without tools (with fallback)
        try {
          if (remaining() < 1800) content = lastToolText || FALLBACK_TEXT;
          else {
            const final = await callGuarded(false, true);
            content = final.content;
          }
        } catch (e) {
          finish = "error";
          content = lastToolText || FALLBACK_TEXT;
          audit("llm.error", { error: String(e).slice(0, 300) }, station?.id, agent.id);
        }
      }
    }
  } catch (e) {
    finish = "error";
    if (e instanceof LlmError && agent.fallback_model && !fallbackUsed && remaining() >= 1800) {
      try {
        fallbackUsed = true;
        events.onFallback?.(agent.model, agent.fallback_model);
        const r = await doCall(agent.fallback_model, false, false);
        content = r.content;
        finish = "answer";
      } catch {
        content = FALLBACK_TEXT;
      }
    } else {
      content = lastToolText || FALLBACK_TEXT;
    }
    audit("agent.error", { error: String(e).slice(0, 300) }, station?.id, agent.id);
  }

  // Все попытки (основная, повтор, запасная) дали пустоту — колонка не должна молчать.
  if (cleanOf(content) === "") {
    trace.problems.push({kind:'llm.empty',details:'give_up: все попытки дали пустоту'});
    finish = "error";
    content = FALLBACK_TEXT;
    audit("llm.empty", { stage: "give_up" }, station?.id, agent.id);
  }

  // Includes final/fallback branches, not just the first model answer.
  if (hasMutationIntent(String(userText)) && !controlEvidence && outcome === 'answer') {
    content = noControlText; outcome = mutationsAllowed ? 'not_sent' : 'dry_run_blocked';
  }
  const cleaned = cleanOf(content);
  const msTotal = Date.now() - t0;
  Object.assign(trace,{answer:cleaned,finish,msTotal,rounds,fallbackUsed});
   if(finish==='error') trace.problems.push({kind:'llm.failed',details:`Фактический ответ: ${redactSecrets(cleaned).slice(0,700)}`});
   if(finish==='budget' || remaining() < 100) trace.problems.push({kind:'llm.budget',details:remaining()<1800?'voice_deadline':'max_rounds'});
  if(fallbackUsed && recordFallback(agent.slug)) trace.problems.push({kind:'llm.fallback',details:'Не менее 3 переходов на запасную модель за 10 минут'});
  if(trace.problems.length) notify({kind:trace.problems[0].kind,station,agent:agent.slug,trace});

  if (sessionKey) {
    setSession(sessionKey, {
      ...session,
      seenTools: [],
      lastAgent: agent.id,
      updatedAt: Date.now(),
      ...(nextClarification ? { pendingClarification: nextClarification } : {}),
    });
  }

  tracedAudit("voice.asr", {
    text: redactSecrets(String(userText)).replace(/\s+/g, " ").trim().slice(0, 300),
    station: station?.device,
  });
  tracedAudit("voice.final", {
    text: redactSecrets(cleaned).slice(0, 1000),
    outcome: ["executed", "no_op", "clarify", "rejected", "unavailable", "unconfirmed"].includes(outcome)
      ? outcome
      : outcome === "clarification"
        ? "clarify"
        : "no_op",
    route: "legacy",
    ms: msTotal,
    station: station?.device,
    ...(fallbackUsed ? { model: agent.fallback_model, fallback: true } : { model: agent.model }),
  });
  audit("agent.run", {
    traceId: trace.traceId,
    slug: agent.slug,
    ms: msTotal,
    rounds,
    fallbackUsed,
    overheadMs,
    finish,
    chars: cleaned.length,
  }, station?.id, agent.id);
  tracedAudit('agent.final', { outcome, finish, ms: msTotal, rounds, fallbackUsed,
    controlEvidence, answer: redactSecrets(cleaned).slice(0, 1000) });

  return { content: cleaned, msTotal, rounds, fallbackUsed, overheadMs, finish };
}
