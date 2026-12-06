import test from 'node:test';
import assert from 'node:assert/strict';

// Конфиг до импортов dist: пороги по умолчанию (0.85/0.15) — тестируем как есть.
const { db } = await import('../dist/db.js');
const {
  classifyTask,
  normText,
  stripAlice,
  parseNumeral,
  numeralInWords,
  parseDurationSec,
  getPendingLaneClarification,
  setPendingLaneClarification,
  resolveLaneReply,
  CLASSIFIER_VERSION,
} = await import('../dist/lanes/classifier.js');

const st = { device: 'test-lanes-device' };

const laneOf = (text, cfg) => classifyTask(text, { station: st, cfg });

test('lanes: классификация золотых фраз (§1.5) — сервисные', () => {
  const cases = [
    ['включи музыку', 'yandex_service', 'media.play'],
    ['Алиса, включи музыку', 'yandex_service', 'media.play'],
    ['выключи музыку', 'yandex_service', 'media.stop'],
    ['останови музыку', 'yandex_service', 'media.stop'],
    ['пауза', 'yandex_service', 'media.pause'],
    ['продолжи', 'yandex_service', 'media.play'],
    ['громче', 'yandex_service', 'volume.adjust'],
    ['тише', 'yandex_service', 'volume.adjust'],
    ['сделай потише', 'yandex_service', 'volume.adjust'],
    ['громкость двадцать', 'yandex_service', 'volume.set'],
    ['поставь громкость на сорок', 'yandex_service', 'volume.set'],
    ['следующий трек', 'yandex_service', 'media.next'],
    ['предыдущий трек', 'yandex_service', 'media.previous'],
    ['поставь таймер на пять минут', 'yandex_service', 'timer.create'],
    ['выключи таймер', 'yandex_service', 'timer.cancel'],
  ];
  for (const [text, lane, intent] of cases) {
    const d = laneOf(text);
    assert.equal(d.lane, lane, `${text}: lane`);
    assert.equal(d.intent, intent, `${text}: intent`);
    assert.ok(d.confidence >= 0.85, `${text}: confidence ${d.confidence} >= 0.85`);
    assert.ok(d.margin >= 0.15, `${text}: margin ${d.margin} >= 0.15`);
    assert.ok(d.rule_ids.length > 0, `${text}: rule_ids непусты (детерминированность)`);
  }
});

test('lanes: изоляция — «выключи музыку» это стоп плеера, не свет', () => {
  const d = laneOf('выключи музыку');
  assert.equal(d.intent, 'media.stop');
  assert.ok(!d.rule_ids.includes('home_subject'), 'домашний предмет не сработал');
  assert.ok(d.rule_ids.includes('service_subject'), 'сервисный предмет победил бытовой глагол (§1.3.2)');
});

test('lanes: home — «включи мох» (неизвестный предмет) уходит в дом, не в сервис', () => {
  const d = laneOf('включи мох');
  assert.equal(d.lane, 'home');
  assert.equal(d.intent, null);
  assert.ok(d.rule_ids.includes('imperative_verb'), '§1.3.3: цель разрешает Alfred');
  // изоляция в обе стороны: фраза про свет не уходит в медиа
  for (const t of ['включи мох', 'выключи свет', 'включи торшер', 'выключи чайник']) {
    assert.equal(laneOf(t).lane, 'home', `${t}: home`);
  }
});

test('lanes: general — вопросы/разговор не перехватываются (прежний путь, мозг)', () => {
  for (const t of ['что со светом', 'расскажи анекдот', 'какая погода', 'который час']) {
    const d = laneOf(t);
    assert.equal(d.lane, 'general', `${t}: general`);
    assert.equal(d.intent, null);
    assert.ok(d.confidence < 0.85, `${t}: ниже порога — passthrough, не перехват`);
    assert.equal(d.imperative, false, `${t}: не команда`);
  }
});

test('lanes: clarify — структурные guards', () => {
  const multi = laneOf('включи свет и музыку');
  assert.equal(multi.lane, 'clarify');
  assert.equal(multi.intent, null);
  assert.ok(multi.rule_ids.includes('guard.multi_action'));
  assert.equal(multi.imperative, true);
  assert.ok(multi.pending?.length >= 2, 'кандидаты multi-action');

  const bare = laneOf('включи');
  assert.equal(bare.lane, 'clarify');
  assert.ok(bare.rule_ids.includes('guard.bare_verb'));
  assert.match(bare.question, /включить: музыку или свет/);
  assert.deepEqual(bare.pending?.map((c) => c.label), ['музыку', 'свет', 'таймер']);

  const noIntent = laneOf('включи колонку');
  assert.equal(noIntent.lane, 'clarify');
  assert.ok(noIntent.rule_ids.includes('guard.service_no_intent'), 'сервис без интента — вопрос, не угаданный play');
});

test('lanes: пороги — граница 0.85 и margin 0.15 (§1.4)', () => {
  // «пауза» весит ровно 0.85 → проходит; чуть выше порог — уже clarify-вопрос.
  const at = laneOf('пауза');
  assert.equal(at.lane, 'yandex_service');
  const above = laneOf('пауза', { minConfidence: 0.86 });
  assert.equal(above.lane, 'clarify');
  assert.equal(above.imperative, true, 'команда ниже порога — уточняющий вопрос без исполнения');

  // узкий margin → вопрос даже при высокой уверенности
  const narrow = laneOf('пауза', { minMargin: 0.9 });
  assert.equal(narrow.lane, 'clarify');
});

test('lanes: порог — неуверенная НЕ-команда уходит прежним путём, не в вопрос', () => {
  const d = laneOf('что со светом', { minConfidence: 0.99 });
  assert.equal(d.lane, 'general');
  assert.equal(d.question, undefined, 'вопрос задаём только командам');
});

test('lanes: нормализация — NFKC, регистр, ё→е, пунктуация, wake-слово', () => {
  assert.equal(normText('  Алиса, Выключи Музыку! '), 'алиса выключи музыку');
  assert.equal(stripAlice('алиса включи музыку'), 'включи музыку');
  assert.equal(stripAlice('алисаиванова включи'), 'алисаиванова включи', 'не отрезаем слово целиком');
  const d = laneOf('Алиса, ВЫКЛЮЧИ МУЗЫКУ!');
  assert.equal(d.lane, 'yandex_service');
  assert.equal(d.intent, 'media.stop');
  // ё→е: «поставь таймёр на пять минут» с ё
  assert.equal(laneOf('поставь таймёр на пять минут').intent, 'timer.create');
});

test('lanes: числительные и длительности', () => {
  assert.equal(parseNumeral(['двадцать', 'пять']), 25);
  assert.equal(parseNumeral(['сорок']), 40);
  assert.equal(parseNumeral(['сто']), 100);
  assert.equal(parseNumeral(['громкость']), null);
  assert.equal(numeralInWords(['громкость', 'на', 'двадцать']), 20);
  assert.equal(numeralInWords(['поставь', 'громкость']), null);
  assert.equal(parseDurationSec(['на', 'пять', 'минут']), 300);
  assert.equal(parseDurationSec(['таймер', 'десять', 'секунд']), 10);
  assert.equal(parseDurationSec(['таймер']), null);
  assert.deepEqual(laneOf('поставь таймер на пять минут').args, { duration_s: 300 });
  assert.deepEqual(laneOf('громкость двадцать').args, { level: 20 });
  assert.deepEqual(laneOf('громче').args, { delta: 10 });
  assert.deepEqual(laneOf('тише').args, { delta: -10 });
});

test('lanes: громкость выше 100 клампится на уровне классификатора', () => {
  assert.deepEqual(laneOf('громкость двести').args, { level: 100 });
  assert.equal(laneOf('громкость двести').intent, 'volume.set');
});

test('lanes: pending — одноразовый, TTL, восстановление команды', () => {
  const dev = 'pending-device';
  try {
    setPendingLaneClarification(dev, null);
    assert.equal(getPendingLaneClarification(dev), null);

    setPendingLaneClarification(dev, {
      original: 'включи',
      candidates: [
        { label: 'музыку', restored: 'включи музыку' },
        { label: 'свет', restored: 'включи свет' },
      ],
      expiresAt: Date.now() + 60_000,
    });
    // ответ-предмет восстанавливает полную команду
    assert.equal(resolveLaneReply(dev, 'музыку'), 'включи музыку');
    // одноразовость: после любого ответа ожидание снято
    assert.equal(getPendingLaneClarification(dev), null);

    // TTL
    setPendingLaneClarification(dev, {
      original: 'выключи',
      candidates: [{ label: 'музыку', restored: 'выключи музыку' }],
      expiresAt: Date.now() - 1,
    });
    assert.equal(getPendingLaneClarification(dev), null);
    assert.equal(resolveLaneReply(dev, 'музыку'), null);

    // не-ответ (длинная фраза) — новая команда, не восстановление
    setPendingLaneClarification(dev, {
      original: 'включи',
      candidates: [{ label: 'музыку', restored: 'включи музыку' }],
      expiresAt: Date.now() + 60_000,
    });
    assert.equal(resolveLaneReply(dev, 'включи свет на кухне и в коридоре'), null);
    assert.equal(getPendingLaneClarification(dev), null, 'pending снят одноразово');
  } finally {
    setPendingLaneClarification('pending-device', null);
  }
});

test('lanes: версия классификатора фиксирована (аудит/совместимость)', () => {
  assert.equal(CLASSIFIER_VERSION, 'lanes-1');
});
