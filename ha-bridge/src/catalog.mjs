// Каталоги, которые адаптер отдаёт HA. Ключей и адресов моделей здесь нет.
// Голоса — белый список моста (panel/lib/ttsVoices.ts). Модели — только имена,
// которые агент уже сохранил у себя; LiteLLM напрямую не опрашивается.

export const ALFRED_MODES = [
  { id: "off", label: "выключен" },
  { id: "shadow", label: "тень" },
  { id: "dry_run", label: "проверка" },
  { id: "live", label: "живой" },
];

export const BRAIN_MODES = [
  { id: "legacy", label: "прежний" },
  { id: "openclaw", label: "openclaw" },
];

export const VOICES = ["ermil", "zahar", "oksana", "jane", "shitova", "omazh"].flatMap((id) => [
  { id, label: id },
  { id: `${id}@good`, label: `${id}, радостный` },
  { id: `${id}@neutral`, label: `${id}, нейтральный` },
]);

const VOICE_IDS = new Set(VOICES.map((v) => v.id));

export function knownVoice(value) {
  if (typeof value !== "string" || !value) return null;
  return VOICE_IDS.has(value) ? value : null;
}
