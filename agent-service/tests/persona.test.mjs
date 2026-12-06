import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Персона — до импортов dist ничего специфичного не нужно (config читает env,
// но PERSONA_FILE задаём явно при вызове loadPersona).
const { loadPersona, personaLoadError } = await import('../dist/persona/loader.js');
const { buildPersonaPrompt, activeMode } = await import('../dist/persona/build.js');
const { POLICY_PROMPT } = await import('../dist/persona/safety.js');

const REPO_PERSONA = path.resolve('config/persona.home.yaml');

function tmpYaml(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-test-'));
  const p = path.join(dir, 'persona.yaml');
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

test('persona.home.yaml загружается и валидируется', () => {
  const p = loadPersona(REPO_PERSONA);
  assert.ok(p, 'persona must load');
  assert.equal(p.name, 'Алиса');
  assert.equal(p.ownerForm, 'ты');
  for (const f of ['identity', 'style', 'boundaries', 'home']) assert.ok(p[f].length > 20);
  assert.equal(p.roomAliases['прихожая'], 'коридор');
  assert.ok(p.targetAliases['подсветка в коридоре']);
  assert.equal(p.schedule.night, '23:00-07:00');
  assert.equal(p.speech.confirmMaxChars, 60);
  assert.equal(p.speech.hardMaxChars, 1024);
  assert.ok(p.alarms.leakText.includes('Протечка') || p.alarms.leakText.toLowerCase().includes('протечк'));
});

test('порядок слоёв промпта фиксирован: безопасность→дом→режим→характер→стиль→фразы→TTS', () => {
  const p = loadPersona(REPO_PERSONA);
  const station = { room: 'Детская', name: 'Станция Детская', device: '192.168.88.79-5555' };
  const prompt = buildPersonaPrompt(p, { station, mode: 'weekday' });
  const order = [
    POLICY_PROMPT.slice(0, 30),
    'Дом и контекст:',
    'Режим «будни»',
    'Характер:',
    'Чего не делает:',
    'Как говорит:',
    'Готовые реплики',
    'Формат речи',
  ];
  let prev = -1;
  for (const marker of order) {
    const i = prompt.indexOf(marker);
    assert.ok(i >= 0, `слой не найден: ${marker}`);
    assert.ok(i > prev, `порядок нарушен: ${marker}`);
    prev = i;
  }
  // Чипы станции отрендерены один раз, заглушек не осталось.
  assert.ok(prompt.includes('Детская'));
  assert.ok(!prompt.includes('{{room}}'));
  assert.ok(!prompt.includes('{{station_name}}'));
  assert.ok(!prompt.includes('{{time}}'));
  // Правила пилотной станции присутствуют.
  assert.ok(prompt.includes('подсветка'));
  assert.ok(prompt.includes('коридор'));
});

test('режим ночь выбирается окном через полночь, днём — будни', () => {
  const p = loadPersona(REPO_PERSONA);
  assert.equal(activeMode(p, new Date('2026-11-26T23:30:00')), 'night');
  assert.equal(activeMode(p, new Date('2026-11-26T03:59:00')), 'night');
  assert.equal(activeMode(p, new Date('2026-11-26T13:00:00')), 'weekday');
  const night = buildPersonaPrompt(p, { mode: 'night' });
  assert.ok(night.includes('Режим «ночь»'));
  assert.ok(!night.includes('Режим «будни»'));
});

test('битый YAML → null (колонка уйдёт в legacy, не замолчит)', () => {
  const p = tmpYaml('identity: [сломано\n  - не так\n');
  assert.equal(loadPersona(p), null);
  assert.ok(personaLoadError());
});

test('id/токены/IP в персоне отклоняются (секреты не едут в промпт)', () => {
  const p = tmpYaml(`
identity: |
  Хороший характер, но тут entity_id light.corridor.
style: краткий
boundaries: честный
home: комната колонки
`);
  assert.equal(loadPersona(p), null);
});

test('отсутствующий файл → null; лимиты длины клампятся', () => {
  assert.equal(loadPersona('/nonexistent/persona.yaml'), null);
  const p = tmpYaml(`
identity: спокоен
style: краток
boundaries: честен
home: дом
speech:
  normal_max_chars: 99999
  hard_max_chars: 99999
  confirm_max_chars: 1
`);
  const persona = loadPersona(p);
  assert.ok(persona);
  assert.equal(persona.speech.normalMaxChars, 600);
  assert.equal(persona.speech.hardMaxChars, 1024);
  assert.equal(persona.speech.confirmMaxChars, 20);
});
