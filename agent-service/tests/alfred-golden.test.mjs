import test from 'node:test';
import assert from 'node:assert/strict';
import { getEngine, modelAvailable } from '../dist/alfred/engine.js';
import { normalizeDevice, normalizeRoom } from '../dist/alfred/policy.js';

/**
 * Golden-набор русских команд на РЕАЛЬНОЙ модели alfred-1 (ONNX + tokenizer).
 * Точность и latency измеряются здесь, отдельно от policy-тестов
 * (tests/alfred-policy.test.mjs, синтетический каталог, без ONNX).
 */
const golden = [
  { text: 'выключи свет на кухне', action: 'turn_off', device: 'свет', room: 'кухня' },
  { text: 'включи свет', action: 'turn_on', device: 'свет', room: null },
  { text: 'вруби свет в детской', action: 'turn_on', device: 'свет', room: 'детская' },
  { text: 'зажги свет в спальне', action: 'turn_on', device: 'свет', room: 'спальня' },
  { text: 'погаси свет в гостиной', action: 'turn_off', device: 'свет', room: 'гостиная' },
  { text: 'выключи свет в коридоре', action: 'turn_off', device: 'свет', room: 'коридор' },
  { text: 'включи лампочку на кухне', action: 'turn_on', device: 'свет', room: 'кухня' },
  { text: 'включи телевизор в гостиной', action: 'turn_on', device: 'телевизор', room: 'гостиная' },
  { text: 'выключи телек', action: 'turn_off', device: 'телевизор', room: null },
  { text: 'включи кондиционер в спальне', action: 'turn_on', device: 'кондиционер', room: 'спальня' },
  { text: 'выключи кондей', action: 'turn_off', device: 'кондиционер', room: null },
  { text: 'включи вентилятор в кабинете', action: 'turn_on', device: 'вентилятор', room: 'кабинет' },
  { text: 'открой шторы в спальне', action: 'open', device: 'шторы', room: 'спальня' },
  { text: 'закрой шторы', action: 'close', device: 'шторы', room: null },
  { text: 'не выключай свет', action: 'negate_off', device: 'свет', room: null },
  { text: 'не включай телевизор', action: 'negate_on', device: 'телевизор', room: null },
  { text: 'включи свет на 50 процентов', action: 'set_value', device: 'свет', value: '50' },
  { text: 'сделай свет красным', action: 'set_color', device: 'свет', color: 'красный' },
  { text: 'какая температура в детской', action: 'get_value', metric: 'температура', room: 'детская' },
  { text: 'заведи таймер на 10 минут', anyAction: 'timer', duration: '10' },
  { text: 'расскажи анекдот', action: 'out_of_scope' },
  { text: 'как дела', action: 'out_of_scope' },
  { text: 'включи свет и выключи телевизор', action: 'multi' },
];

const COLOR_FORMS = { красный: ['красный', 'красным'], синий: ['синий', 'синим'], зелёный: ['зелёный', 'зелёным', 'зеленый', 'зеленым'] };
const normColor = (v) => {
  const l = v.toLowerCase();
  for (const [canon, forms] of Object.entries(COLOR_FORMS)) if (forms.includes(l)) return canon;
  return l;
};

const hasModel = modelAvailable();

test('alfred golden: точность и latency на реальной модели', { skip: !hasModel && 'модель alfred-1 недоступна (ALFRED_MODEL_DIR)' }, async () => {
  const engine = await getEngine();
  assert.ok(engine, 'engine загрузился');

  // --- cold latency: первый инференс после инициализации ---
  const coldT0 = Date.now();
  await engine.predict('включи свет');
  const coldMs = Date.now() - coldT0;

  // --- точность ---
  let actionOk = 0;
  let slotTotal = 0;
  let slotOk = 0;
  const misses = [];
  for (const g of golden) {
    const predictions = await engine.predict(g.text);
    if (g.action === 'multi') {
      const ok = predictions.length >= 2;
      if (ok) actionOk++;
      else misses.push(`${g.text}: ожидал multi, получил ${predictions.length}`);
      continue;
    }
    if (g.anyAction) {
      const hit = predictions.find((p) => p.action === g.anyAction);
      if (hit) actionOk++;
      else misses.push(`${g.text}: нет сегмента ${g.anyAction} (${predictions.map((p) => p.action).join('/')})`);
      continue;
    }
    const p = predictions[0];
    if (p?.action === g.action) actionOk++;
    else misses.push(`${g.text}: action ${p?.action} != ${g.action}`);
    const checkSlot = (entity, expected, normalize) => {
      if (!expected) return;
      slotTotal++;
      const slot = p?.slots?.find((s) => s.entity === entity);
      const got = slot ? normalize(slot.value) : null;
      if (got === expected || (entity === 'value' && slot?.value?.includes(expected)) ||
          (entity === 'duration' && slot?.value?.includes(expected)) ||
          (entity === 'metric' && slot?.value === expected) ||
          (entity === 'color' && slot?.value === expected)) {
        slotOk++;
      } else {
        misses.push(`${g.text}: slot ${entity} «${slot?.value}» != «${expected}»`);
      }
    };
    checkSlot('device', g.device, normalizeDevice);
    checkSlot('room', g.room, normalizeRoom);
    checkSlot('value', g.value, (v) => v);
    checkSlot('metric', g.metric, (v) => v);
    checkSlot('color', g.color, normColor);
    checkSlot('duration', g.duration, (v) => v);
  }

  // --- warm latency ---
  const warmRuns = 30;
  const warmT0 = Date.now();
  for (let i = 0; i < warmRuns; i++) await engine.predict(golden[i % golden.length].text);
  const warmAvgMs = (Date.now() - warmT0) / warmRuns;

  const actionAccuracy = actionOk / golden.length;
  const slotAccuracy = slotTotal ? slotOk / slotTotal : 1;
  console.log(
    `[alfred-golden] action=${(actionAccuracy * 100).toFixed(1)}% (${actionOk}/${golden.length}) ` +
      `slots=${(slotAccuracy * 100).toFixed(1)}% (${slotOk}/${slotTotal}) ` +
      `cold=${coldMs}ms warm=${warmAvgMs.toFixed(1)}ms`,
  );
  if (misses.length) console.log('[alfred-golden] промахи:\n  ' + misses.join('\n  '));

  assert.ok(actionAccuracy >= 0.85, `action accuracy ${(actionAccuracy * 100).toFixed(1)}% < 85%`);
  assert.ok(slotAccuracy >= 0.8, `slot accuracy ${(slotAccuracy * 100).toFixed(1)}% < 80%`);
  assert.ok(warmAvgMs < 100, `warm latency ${warmAvgMs.toFixed(1)}ms >= 100ms`);
  assert.ok(coldMs < 10_000, `cold latency ${coldMs}ms >= 10s`);
});

test('alfred engine: регистр ASR — заглавная первая буква не меняет распознавание', { skip: !hasModel && 'модель alfred-1 недоступна (ALFRED_MODEL_DIR)' }, async () => {
  const engine = await getEngine();
  assert.ok(engine, 'engine загрузился');
  // Инцидент 26.11.2026: ASR даёт заглавную первую букву («Выключи …»);
  // tokenizer.json несёт BertNormalizer lowercase:false (артефакт экспорта),
  // словарь rubert-tiny2 без заглавной кириллицы → глагол уходил в [UNK],
  // action-голова деградировала до turn_on (инверсия исполнения). Регистр
  // нормализуется принудительно при словаре без заглавной кириллицы.
  const pairs = [
    ['Выключи свет', 'выключи свет', 'turn_off'],
    ['Выключи свет в кабинете', 'выключи свет в кабинете', 'turn_off'],
    ['Включи свет', 'включи свет', 'turn_on'],
    ['Включи мох', 'включи мох', 'turn_on'],
  ];
  for (const [caps, lower, wantAction] of pairs) {
    const a = await engine.predict(caps);
    const b = await engine.predict(lower);
    assert.equal(a[0]?.action, wantAction, `«${caps}» → ${wantAction}`);
    assert.equal(a[0]?.action, b[0]?.action, `action «${caps}» == action «${lower}»`);
    assert.deepEqual(
      (a[0]?.slots ?? []).map((s) => s.entity),
      (b[0]?.slots ?? []).map((s) => s.entity),
      `слоты «${caps}» == «${lower}»`,
    );
  }
});
