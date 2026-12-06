import type { YandexDevice, YandexGroup, YandexScenario } from "./yandex-iot.js";

export type CloudTarget = { hit: YandexDevice | YandexGroup; isGroup: boolean; isScenario?: boolean };
type Household = { devices: YandexDevice[]; groups: YandexGroup[]; scenarios?: YandexScenario[] };

export function normalizeTarget(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

const letters: Record<string, string> = Object.fromEntries(
  [..."абвгдежзийклмнопрстуфхцчшщъыьэюя"].map((c, i) =>
    [c, ["a","b","v","g","d","e","zh","z","i","y","k","l","m","n","o","p","r","s","t","u","f","kh","ts","ch","sh","shch","","y","","e","yu","ya"][i]])
);
const latin = (s: string) => [...s].map(c => letters[c] ?? c).join("");
const generic = new Set(["свет", "лампа", "лампы", "лампочка", "устройство", "коридор", "light", "lamp"]);
const commands = new Set(["включи", "выключи", "включить", "выключить", "переключи", "пожалуйста", "в", "на", "во"]);
const phraseIn = (a: string, b: string) => (` ${a} `).includes(` ${b} `);

const roomForms: Record<string, string> = {};
for (const forms of [
  ['кабинет', 'кабинете', 'кабинета'], ['детская', 'детской', 'детскую'],
  ['гостиная', 'гостиной', 'гостиную'], ['спальня', 'спальне', 'спальни', 'спальню'],
  ['ванная', 'ванной', 'ванную'], ['коридор', 'коридоре', 'коридора'],
  ['кухня', 'кухне', 'кухни', 'кухню'], ['туалет', 'туалете', 'туалета'],
]) for (const form of forms) roomForms[form] = forms[0];
const roomNorm = (text: string) => normalizeTarget(text).split(' ').map(w => roomForms[w] ?? w).join(' ');
const isLight = (device: YandexDevice) => device.type === 'devices.types.light' || device.type?.startsWith('devices.types.light.');

function roomQuery(household: Household, target: string) {
  const q = roomNorm(target);
  const rooms = [...new Set(household.devices.map(d => d.roomName).filter((r): r is string => !!r))];
  // Longest first: «коридор второй этаж» is not the same as «коридор».
  const mentioned = rooms.filter(r => phraseIn(q, roomNorm(r))).sort((a, b) => b.length - a.length);
  const selected = mentioned.filter(r => !mentioned.some(other => other !== r && phraseIn(roomNorm(other), roomNorm(r))));
  const rest = selected.reduce((s, r) => s.replace(` ${roomNorm(r)} `, ' '), ` ${q} `)
    .trim().split(/\s+/).filter(w => !commands.has(w)).join(' ');
  return { rooms: selected, rest };
}

/** A distinctive short name beats generic room/type words; never guess among ties. */
export function matchScore(name: string, target: string): number {
  const norm = normalizeTarget(name);
  const q = normalizeTarget(target);
  if (!norm || !q) return 0;
  const query = q.split(" ").filter(w => !commands.has(w)).join(" ");
  const score = (n: string, t: string): number => {
    if (!t) return 0;
    if (n === t) return 100;
    if (phraseIn(n, t) || phraseIn(t, n)) {
      return n.split(" ").some(w => !generic.has(w) && !generic.has(norm)) ? 80 : 20;
    }
    const words = n.split(" ").filter(w => phraseIn(t, w));
    return words.some(w => w.length >= 3 && !generic.has(w)) ? 60 : words.length ? 10 : 0;
  };
  const native = score(norm, query);
  // Transliteration is weaker than the same match in the original alphabet.
  return Math.max(native, Math.max(0, score(latin(norm), latin(query)) - 5));
}

export function cloudCandidates(household: Household, target: string) {
  const query = roomQuery(household, target);
  return [
    ...household.devices.map(hit => ({ hit, isGroup: false })),
    ...household.groups.map(hit => ({ hit, isGroup: true })),
  ].map(candidate => {
    if (!query.rooms.length) return { ...candidate, score: matchScore(candidate.hit.name, target) };
    const inRoom = query.rooms.some(room => candidate.hit.roomName === room ||
      (candidate.isGroup && phraseIn(roomNorm(candidate.hit.name), roomNorm(room))));
    if (!inRoom) return { ...candidate, score: 0 };
    const genericLight = /^(свет|лампы|лампа|освещение|лампочки)$/.test(query.rest);
    const nameScore = matchScore(candidate.hit.name, query.rest);
    const score = genericLight
      ? (!candidate.isGroup && isLight(candidate.hit as YandexDevice) ? 300 : 0)
      : (nameScore > 0 ? 200 + nameScore : 0);
    return { ...candidate, score };
  })
    .filter(candidate => candidate.score > 0).sort((a, b) => b.score - a.score);
}

/** Return ties explicitly. A named group is one target, not a batch of devices. */
export function cloudSelection(household: Household, target: string): CloudTarget[] {
  const exactNorm = (s: string) => normalizeTarget(s).split(' ').filter(w => !commands.has(w)).join(' ');
  const exact = [...household.devices.map(hit => ({ hit, isGroup: false })),
    ...household.groups.map(hit => ({ hit, isGroup: true }))]
    .filter(t => exactNorm(t.hit.name) === exactNorm(target));
  // Distinctive full names (including named groups) beat generic room expansion.
  const q = normalizeTarget(target).split(' ').filter(w => !commands.has(w)).join(' ');
  if (exact.length && q.split(' ').some(w => !generic.has(w))) return exact;
  const candidates = cloudCandidates(household, target);
  return candidates.filter(c => c.score === candidates[0]?.score);
}

const scenarioVerbs: Record<string, string> = {
  включи: 'on', включить: 'on', включение: 'on', выключи: 'off', выключить: 'off', выключение: 'off',
  пауза: 'pause', паузу: 'pause', приостанови: 'pause', продолжи: 'resume', продолжить: 'resume', возобнови: 'resume',
};
export function scenarioIntent(text: string): string | undefined {
  const intents = [...new Set(normalizeTarget(text).split(' ').map(w => scenarioVerbs[w]).filter(Boolean))];
  return intents.length === 1 ? intents[0] : intents.length ? 'conflict' : undefined;
}
const scenarioSubject = (text: string) => normalizeTarget(text).split(' ')
  .filter(w => !scenarioVerbs[w] && !['поставь', 'поставить', 'на', 'пожалуйста', 'сценарий', 'запусти', 'запустить'].includes(w))
  .map(w => w === 'проектора' ? 'проектор' : w).join(' ');

/** Action and subject must both agree. Never match «выключение» by substring «включение». */
export function smartHomeSelection(household: Household, target: string, action: string): CloudTarget[] {
  const scenarios = household.scenarios ?? [];
  if (action === 'run_scenario') return scenarios.filter(s => normalizeTarget(s.name) === normalizeTarget(target))
    .map(hit => ({ hit, isGroup: false, isScenario: true }));
  const intent = scenarioIntent(target);
  const effective = action === 'resolve' ? intent : action;
  if (intent && effective !== intent) return [];
  const matching = scenarios.filter(s => effective && scenarioIntent(s.name) === effective &&
    scenarioSubject(s.name) === scenarioSubject(target)).map(hit => ({ hit, isGroup: false, isScenario: true }));
  // Pause/resume have no device capability implementation here: never turn them into on/off.
  const devices = ['pause', 'resume'].includes(effective ?? '') ? [] : cloudSelection(household, target);
  if (devices.length === 1) return devices;
  return devices.length ? [...devices, ...matching] : matching;
}

/** A control caller may only act on a unique result; ambiguity is never a batch. */
export function resolveCloudTargets(household: Household, target: string): CloudTarget[] {
  const candidates = cloudSelection(household, target);
  return candidates.length === 1 ? candidates : [];
}

export type ClarificationCandidate = { id: string; isGroup: boolean; isScenario?: boolean; name: string; roomName?: string };
export type PendingClarification = {
  action: string; target: string; value?: number; color?: string;
  candidates: ClarificationCandidate[]; expiresAt: number;
};

export const clarificationCandidates = (targets: CloudTarget[]): ClarificationCandidate[] =>
  targets.map(t => ({ id: t.hit.id, isGroup: t.isGroup, ...(t.isScenario ? { isScenario: true } : {}), name: t.hit.name, roomName: t.hit.roomName }));

export function clarificationText(candidates: ClarificationCandidate[], action: string): string {
  const names = candidates.map(c => normalizeTarget(c.name));
  const labels = candidates.slice(0, 4).map((c, i) => {
    const duplicate = names.filter(n => n === names[i]).length > 1;
    const label = duplicate ? (c.roomName || c.name) : c.name;
    const sameLabel = candidates.filter(other =>
      normalizeTarget(duplicate ? (other.roomName || other.name) : other.name) === normalizeTarget(label)).length > 1;
    return `${c.isScenario ? 'сценарий ' : ''}${label}${sameLabel ? `, вариант ${i + 1}` : ''}`;
  });
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} и ${labels.at(-1)}` : labels[0];
  const verb = action === 'off' ? 'выключить' : action === 'on' ? 'включить' : action === 'toggle' ? 'переключить'
    : action === 'brightness' ? 'изменить яркость' : action === 'color' ? 'изменить цвет'
    : action === 'pause' ? 'поставить на паузу' : action === 'resume' ? 'продолжить' : action === 'run_scenario' ? 'запустить сценарий' : 'выбрать';
  return `Нашла несколько: ${list}${candidates.length > 4 ? ` и ещё ${candidates.length - 4}` : ''}. Где ${verb}?`;
}

/** New commands must never inherit an earlier action. Only short selections qualify. */
export function isClarificationReply(text: string): boolean {
  const q = normalizeTarget(text);
  return !!q && q.split(' ').length <= 5 &&
    !/\b(?:on|off|toggle)\b/.test(q) &&
    !/(включ|выключ|переключ|погаси|зажги|постав|продолж|возобнов|запуст|приостанов|сделай|установ|расскаж|скажи|покажи|отмен|стоп|хватит)/.test(q);
}

export function selectClarification(candidates: ClarificationCandidate[], text: string): ClarificationCandidate[] {
  const q = roomNorm(text).split(' ').filter(w => !['в', 'во', 'на', 'вариант', 'пожалуйста'].includes(w)).join(' ');
  const ordinal = ['первый', 'второй', 'третий', 'четвертый'].indexOf(q);
  const index = ordinal >= 0 ? ordinal : /^[1-4]$/.test(q) ? Number(q) - 1 : -1;
  if (index >= 0) return candidates[index] ? [candidates[index]] : [];
  if (!q) return [];
  return candidates.filter(c => roomNorm(c.name) === q || (!!c.roomName && roomNorm(c.roomName) === q) ||
    roomNorm(`${c.name} ${c.roomName ?? ''}`) === q);
}

export function matchCloud(household: Household, target: string): CloudTarget | null {
  const candidates = resolveCloudTargets(household, target);
  if (candidates.length !== 1) return null;
  return candidates[0];
}
