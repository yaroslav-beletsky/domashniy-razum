// Сборка системного промпта персоны из слоёв. Порядок фиксирован
// (persona-station.md §1): безопасность → факты дома → режим → характер
// (identity + boundaries) → стиль → фразы → правила TTS. Пустой блок
// пропускается. Чипы {{time}}/{{date}}/{{room}}/{{station_name}} рендерятся
// поверх готового текста вызывающим кодом ОДИН раз на turn (chips.ts).
import type { StationRow } from "../db.js";
import { POLICY_PROMPT } from "./safety.js";
import { renderChips, chipValues } from "../loop/chips.js";
import type { Persona } from "./loader.js";

export type ActiveMode = "weekday" | "night" | "quiet" | "guest";

const MODE_LABELS: Record<ActiveMode, string> = {
  weekday: "будни",
  night: "ночь",
  quiet: "тихий час",
  guest: "гость",
};

/** «23:00-07:00» содержит момент времени (окно через полночь — умеет). */
function inWindow(hhmm: string, now: Date): boolean {
  const m = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  const from = Number(m[1]) * 60 + Number(m[2]);
  const to = Number(m[3]) * 60 + Number(m[4]);
  return from <= to ? cur >= from && cur < to : cur >= from || cur < to;
}

/**
 * Детерминированный выбор режима ДО модели (persona-station.md §1: режимы —
 * заменяемые надстройки, расписание — отдельные поля времени). guest
 * автоматически не включается — только будущим явным переключателем.
 */
export function activeMode(p: Persona, now = new Date()): ActiveMode {
  if (p.schedule.night && inWindow(p.schedule.night, now)) return "night";
  if (p.schedule.quiet && inWindow(p.schedule.quiet, now)) return "quiet";
  return "weekday";
}

function block(title: string, text: string): string {
  const t = text.trim();
  return t ? `${title}\n${t}` : "";
}

function phrasesLine(p: Persona): string {
  const items: string[] = [];
  if (p.phrases.greeting) items.push(`приветствие: «${p.phrases.greeting}»`);
  if (p.phrases.waiting) items.push(`ожидание: «${p.phrases.waiting}»`);
  if (p.phrases.accepted) items.push(`принял команду: «${p.phrases.accepted}»`);
  if (p.phrases.empty_asr) items.push(`не расслышал: «${p.phrases.empty_asr}»`);
  if (p.phrases.wrong_name) items.push(`назвали «Алиса» или спросили «ты кто»: «${p.phrases.wrong_name}»`);
  if (p.phrases.error) items.push(`ошибка: «${p.phrases.error}»`);
  return items.length ? `Готовые реплики для повторяющихся ситуаций — используй их дословно, не сочиняй новые:\n${items.join("; ")}.` : "";
}

function aliasesLine(p: Persona): string {
  const rooms = Object.entries(p.roomAliases).map(([k, v]) => `«${k}» = «${v}»`);
  const targets = Object.entries(p.targetAliases).map(([k, v]) => `«${k}» → ${v}`);
  const parts: string[] = [];
  if (rooms.length) parts.push(`Синонимы комнат (считай одной комнатой): ${rooms.join(", ")}.`);
  if (targets.length) parts.push(`Подтверждённые владельцем названия целей: ${targets.join("; ")}.`);
  return parts.join(" ");
}

/**
 * Собрать промпт персоны. Порядок слоёв не настраивается. Чипы контекста
 * станции рендерятся здесь же (значения фиксируются на момент вызова —
 * один раз на turn), поэтому вызывающему коду повторно рендерить не нужно.
 */
export function buildPersonaPrompt(
  p: Persona,
  ctx: { station?: StationRow | null; now?: Date; mode?: ActiveMode } = {},
): string {
  const mode = ctx.mode ?? activeMode(p, ctx.now);
  const identity = `Ты — ${p.name}. С владельцем на «${p.ownerForm}».\n${p.identity.trim()}`;
  const modeText = p.modes[mode]?.trim() ? `Режим «${MODE_LABELS[mode]}»: ${p.modes[mode].trim()}` : "";
  const speech = [
    "Формат речи — ответ озвучивается вслух:",
    `- подтверждение действия — одна фраза до ${p.speech.confirmMaxChars} символов;`,
    `- уточняющий вопрос — до ${p.speech.clarifyMaxChars} символов;`,
    `- обычный ответ — одна-две фразы до ${p.speech.normalMaxChars} символов, подробный по явной просьбе — до ${p.speech.detailMaxChars};`,
    "- никогда не читай вслух id, коды, пароли, токены, URL, IP-адреса, пути, JSON и логи — вместо технического текста скажи «подробности в панели»;",
    "- числа, суммы и время пиши словами («двадцать два градуса», «шесть ноль пять вечера»), температуру и влажность округляй до целого;",
    "- не переспрашивай «что-нибудь ещё» и не начинай с «конечно» — сразу результат.",
  ].join("\n");
  const home = [p.home.trim(), aliasesLine(p)].filter(Boolean).join("\n");
  const layers = [
    POLICY_PROMPT,
    block("Дом и контекст:", home),
    modeText,
    block("Характер:", identity),
    block("Чего не делает:", p.boundaries),
    block("Как говорит:", p.style),
    phrasesLine(p),
    speech,
  ].filter(Boolean);
  const prompt = layers.join("\n\n");
  // Чипы контекста станции: {{room}}/{{station_name}}/{{time}}/{{date}}.
  return renderChips(prompt, chipValues({ station: ctx.station ?? null, now: ctx.now }));
}
