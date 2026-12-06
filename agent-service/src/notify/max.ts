import { createHash } from 'node:crypto';
import { config } from '../config.js';

export interface TraceStep { type: 'llm' | 'tool'; name: string; ms: number; round?: number; args?: unknown; result: string; ok?: boolean; clarification?: boolean }
export interface RunTrace {
  traceId: string; station: AlertEvent['station']; agent: string; userText: string;
  steps: TraceStep[]; problems: { kind: string; details: string }[];
  answer?: string; finish?: string; msTotal?: number; rounds?: number; fallbackUsed?: boolean;
}
export interface AlertEvent {
  kind: string; station?: { device?: string; id?: number | string; name?: string | null; room?: string | null } | null;
  stationKey?: string; agent?: string; trace?: RunTrace; details?: string; title?: string;
  userText?: string; answer?: string; traceId?: string; dedupMs?: number; recovered?: boolean;
}

const envSecretLiterals = Object.entries(process.env)
  .filter(([key, value]) => /TOKEN|KEY|SECRET|PASS|OAUTH/i.test(key) && value && value.length >= 8)
  .map(([, value]) => value!);

/** Never print input, URLs or caught fetch errors: they may contain credentials. */
export function redactSecrets(input: string): string {
  let text = String(input);
  const literals = [...envSecretLiterals];
   literals.push(...[config.litellmApiKey, config.stationSceneDahuaToken, config.quasarIotToken, config.haToken, config.adminToken, config.haAdminToken, config.panelAdminToken,
     config.pepper, config.maxBotToken, config.maxChatId, config.maxUserId].filter((v): v is string => typeof v === 'string' && v.length >= 6));
   for (const v of [...new Set(literals)].sort((a,b) => b.length-a.length)) text = text.split(v).join('[REDACTED]');
  // chat identifiers aren't tokens, but must never escape into diagnostics either.
   for (const v of [config.maxChatId, config.maxUserId, config.maxBotToken]) if (v) text = text.split(v).join('[REDACTED]');
  return text
    .replace(/sk-station-([A-Za-z0-9._:-]+?)-[A-Za-z0-9_-]{8,}/g, 'STATIONKEY($1)')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(/STATIONKEY\(([^)]+)\)/g, 'sk-station-$1-***')
    .replace(/y0_[A-Za-z0-9_-]+/g, 'y0_***')
    .replace(/AQAAA[A-Za-z0-9_-]+/g, 'AQAAA***')
    .replace(/(OAuth|Bearer)\s+\S+/gi, '$1 ***')
    .replace(/(Authorization|X-Api-Key|Cookie|Set-Cookie)\s*[:=]\s*[^\r\n]+/gi, '$1: ***')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, 'jwt***')
    .replace(/([?&](?:token|key|sig)=)[^&\s]+/gi, '$1***');
}
const esc = (s: unknown) => redactSecrets(String(s ?? '')).replace(/[\\_*\[\]()~`>#+=|{}.!-]/g, '\\$&');
const titles: Record<string,string> = {
  'tool.failed':'Инструмент не выполнил команду', 'tool.async_failed':'Фоновая команда не применилась',
  'llm.failed':'Модель не ответила', 'llm.empty':'Модель вернула пустой ответ', 'llm.budget':'Исчерпан бюджет хода',
  'llm.fallback':'Деградация основной модели', 'auth.bad_key':'Неверный ключ станции',
  'route.error':'Ошибка маршрута агента', 'route.upstream':'Шлюз моделей недоступен',
  'station.down':'Колонка недоступна', 'station.up':'снова в строю',
};
export function formatAlert(ev: AlertEvent, suppressed = 0): string {
  const tr = ev.trace;
  const st = ev.station ?? tr?.station;
  const norm = (s?: string | null) => s?.replace(/\s+/g, ' ').trim().toLowerCase();
  const name = [st?.room, norm(st?.room) === norm(st?.name) ? null : st?.name].filter(Boolean).join(' · ') || st?.device || String(st?.id ?? 'Колонка');
  const lines = [`${ev.recovered ? '🟢' : '🔴'} *${esc(name)}* — ${esc(ev.title ?? titles[ev.kind] ?? ev.kind)}`,
    `${new Date().toLocaleString('ru-RU', { timeZone:'Europe/Moscow' })} МСК · агент ${esc(ev.agent ?? tr?.agent ?? '—')} · trace ${esc((ev.traceId ?? tr?.traceId ?? '—').slice(0,12))}`];
  const user = ev.userText ?? tr?.userText, answer = ev.answer ?? tr?.answer;
  if (user) lines.push(`🗣 *Сказали:* «${esc(redactSecrets(user).slice(0,650))}»`);
  if (answer) lines.push(`🔊 *Услышали:* «${esc(redactSecrets(answer).slice(0,650))}»`);
  if (tr) {
    lines.push(`*Трейс хода* — ${esc(tr.finish ?? 'в работе')}, ${tr.msTotal ?? 0} мс, раунды ${tr.rounds ?? 0}, fallback ${tr.fallbackUsed ? 'да' : 'нет'}`);
    tr.steps.forEach((s,i) => lines.push(`${i+1}\\. ${s.type === 'llm' ? `LLM r${s.round ?? 1} ${esc(s.name)}` : `${esc(s.name)}(${esc(redactSecrets(JSON.stringify(s.args ?? {})).slice(0,250))})`} — ${s.ms} мс ${s.clarification ? '❓ clarify' : s.ok === false ? '❌' : '✅'} → ${esc(redactSecrets(s.result).slice(0,220))}`));
  }
  const details = redactSecrets(ev.details ?? tr?.problems.map(p=>`${p.kind}: ${p.details}`).join('\n') ?? ev.kind).replace(/```/g, "'''");
  lines.push('*Детали / ошибка*', '```', details, '```');
  if (suppressed) lines.push(`Подавлено повторов: ${suppressed}`);
  let text = redactSecrets(lines.join('\n'));
  if (text.length > 3800) {
    text = text.slice(0, 3760).replace(/\\$/, '') + '\n…';
    if ((text.match(/```/g)?.length ?? 0) % 2) text += '\n```';
  }
  return redactSecrets(text);
}
export function signature(text: string) {
  return createHash('sha256').update(redactSecrets(text).toLowerCase().replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi,'#').replace(/\d+(?:\.\d+)?\s*(?:ms|мс)?/g,'#').replace(/\s+/g,' ').trim()).digest('hex').slice(0,20);
}
type Entry = { until: number; suppressed: number; ev: AlertEvent };
export class MaxNotifier {
  private queue: {ev: AlertEvent; suppressed: number}[] = [];
  private dedup = new Map<string,Entry>();
  private sent: number[] = [];
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private send: (text:string)=>Promise<void> = sendMax, private now=Date.now, private enabled=()=>config.alertsEnabled) {}
  notify(ev: AlertEvent): void {
    try {
      if (!this.enabled()) return;
      this.expire();
      const key = `${ev.stationKey ?? ev.station?.device ?? ev.trace?.station?.device ?? 'unknown'}|${ev.kind}|${signature(ev.details ?? ev.trace?.problems.map(p=>p.details).join('\n') ?? ev.kind)}`;
      const prev = this.dedup.get(key);
      if (prev) { prev.suppressed++; return; }
      if (this.queue.length >= 100) return;
      // Snapshot before callers mutate their trace, and bound retained input.
      const snapshot = JSON.parse(JSON.stringify(ev)) as AlertEvent;
      this.dedup.set(key,{until:this.now()+(ev.dedupMs ?? 600_000), suppressed:0, ev:snapshot});
      if (this.dedup.size > 1000) this.dedup.delete(this.dedup.keys().next().value!);
      this.queue.push({ev:snapshot,suppressed:0});
      this.start();
      this.scheduleExpiry();
    } catch { /* never interrupt a voice turn */ }
  }
  private scheduleExpiry() {
    if(this.timer) clearTimeout(this.timer);
    if(!this.dedup.size) return;
    const next=Math.min(...[...this.dedup.values()].map(e=>e.until));
    this.timer=setTimeout(()=>{this.timer=undefined;this.expire();this.start();this.scheduleExpiry();},Math.max(1,next-this.now()));
    this.timer.unref();
  }
  private expire() {
    for (const [key,e] of this.dedup) if (e.until <= this.now()) {
      if(e.suppressed && this.queue.length<100) this.queue.push({ev:{...e.ev,title:'Повторы ошибки за окно наблюдения'},suppressed:e.suppressed});
      this.dedup.delete(key);
    }
  }
  private start() { if(!this.running) {this.running=true; void this.work().catch(()=>{}).finally(()=>{this.running=false;});} }
  private async work() {
    while(this.queue.length) {
      this.sent=this.sent.filter(t=>this.now()-t<300_000);
      if(this.sent.length>=20) {await pause(Math.max(1000,300_000-(this.now()-this.sent[0]))); continue;}
      const item=this.queue.shift()!;
      this.sent.push(this.now());
      try {await this.send(formatAlert(item.ev,item.suppressed));} catch {console.warn('[max] delivery failed');}
      await pause(1000);
    }
  }
}
function pause(ms:number) {return new Promise<void>(r=>{const t=setTimeout(r,ms); t.unref();});}
export async function sendMax(text:string):Promise<void> {
  // User IDs and chat IDs are different API namespaces; never infer by sign.
  const recipient = config.maxUserId ? `user_id=${encodeURIComponent(config.maxUserId)}` : `chat_id=${encodeURIComponent(config.maxChatId)}`;
  if (!config.maxBotToken || !(config.maxUserId || config.maxChatId)) return;
  for(let attempt=0;attempt<3;attempt++) {
    let status=0;
    try {
      const r=await fetch(`${config.maxApiBase}/messages?${recipient}&disable_link_preview=true`,{
        method:'POST', headers:{Authorization:config.maxBotToken,'Content-Type':'application/json'},
        body:JSON.stringify({text:redactSecrets(text),format:'markdown',notify:true}),signal:AbortSignal.timeout(5000),redirect:'error',
      });
      status=r.status;
      await r.arrayBuffer();
      if(r.ok) {console.info(`[max] delivered HTTP ${status}`);return;}
    } catch {console.warn('[max] network/timeout'); return;}
    if((status===429 || status>=500) && attempt<2) {await pause(attempt===0?2000:5000);continue;}
    console.warn(`[max] HTTP ${status}`);return;
  }
}
const notifier = new MaxNotifier();
export const notify = (ev: AlertEvent):void => notifier.notify(ev);
const fallbacks = new Map<string,number[]>();
export function recordFallback(agent:string):boolean {
  const now=Date.now(); const times=(fallbacks.get(agent)??[]).filter(t=>now-t<600_000);times.push(now);fallbacks.set(agent,times);
  return times.length>=3;
}
