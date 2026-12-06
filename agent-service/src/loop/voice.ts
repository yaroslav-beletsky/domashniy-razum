// Лимиты голосового ответа: озвучка — узкое место (замеры p50 5.1 с на фразу).
// Подтверждение действия — 1–3 слова (≤60 символов), уточнение — ≤100,
// без канцелярита; остальное — по-прежнему 2–3 короткие фразы.
const VOICE_SUFFIX =
  "\n\nФормат ответа: голосовой, без markdown. Подтверждение действия — 1–3 слова (до 60 символов)," +
  " уточняющий вопрос — до 100 символов, без канцелярита и лишних слов; остальное — 2–3 короткие фразы.";

export function voiceSystemPrompt(base: string): string {
  return `${base.trim()}${VOICE_SUFFIX}`;
}

function withoutMediaLines(input: string): string {
  return input.replace(/^[\t ]*MEDIA:[^\r\n]*(?:\r?\n|$)/gm, "");
}

/** For station adapters that already format the text for speech. */
export function stripVoiceMedia(input: string): string {
  const text = withoutMediaLines(input);
  return text !== input && !text.trim() ? "Снимок в чате" : text;
}

/** Strip thinking blocks, markdown artifacts; trim to ~maxChars at a sentence boundary. */
export function voiceClean(input: string, maxChars = 600): string {
  let t = input.replace(/<｜[^｜]*｜>/g, " "); // tokenizer artifacts: begin/end of sentence etc.
  t = t.replace(/<thinking>[\s\S]*?<\/thinking>/gi, "");
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const noMedia = withoutMediaLines(t);
  const hadMedia = noMedia !== t;
  t = noMedia;
  t = t.replace(/```[\s\S]*?```/g, " ");
  t = t.replace(/`([^`]+)`/g, "$1");
  t = t.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  t = t.replace(/^\s{0,3}#{1,6}\s*/gm, "");
  t = t.replace(/(\*\*|__)(.*?)\1/g, "$2");
  t = t.replace(/(\*|_)([^*_]+)\1/g, "$2");
  t = t.replace(/^\s*[-*+]\s+/gm, "");
  t = t.replace(/^\s*\d+\.\s+/gm, "");
  t = t.replace(/[ \t]+\n/g, "\n");
  t = t.replace(/\n{3,}/g, "\n\n");
  t = t.trim();
  if (!t && hadMedia) return "Снимок в чате";

  if (t.length <= maxChars) return t;
  const cut = t.slice(0, maxChars);
  const m = /^(.*[.!?…])\s+/s.exec(cut);
  const trimmed = m ? m[1] : cut.slice(0, cut.lastIndexOf(" "));
  return (trimmed.length > maxChars * 0.5 ? trimmed : cut) + "…";
}
