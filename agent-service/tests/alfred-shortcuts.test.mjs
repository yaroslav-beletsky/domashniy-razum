import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

// Голосовые ярлыки fast path (владелец, 26.11.2026): дефекты живого
// теста на .48:
//  1) голый глагол без предмета («включи»/«выключи»/«погаси»/«сделай
//     светлее») — применяется к последней цели станции в окне 5–10 минут,
//     без мозга, с короткой озвучкой цели («Выключила мох» — комната
//     добавляется в метку только при неоднозначности: тот же предмет
//     есть в других комнатах; см. живой дефект «Выключил мох. Коридор.
//     Второй этаж» — длинная комната пришивалась всегда);
//     без свежей памяти — эскалация в мозг (раннер), без угадывания;
//  2) медиа-слова («музыка», «песня», «громче», «пауза», «следующая»…)
//     — отдельный интент: честное «Музыкой пока не управляю», свет и
//     память цели не трогаются. Дефект: «выключи музыку» уходила в
//     passthrough no_device и гасила свет из последней цели;
//  3) обращение «Алиса» — дежурное «Я Алиса. Слушаю» (≤1 с, без
//     NLU/каталога/мозга); «Алиса, включи мох» — префикс снимается,
//     команда исполняется обычным путём.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alfred-shortcuts-'));
const bindingsPath = path.join(dir, 'alfred-bindings.json');
// Прод-структура привязок (стиль сохранён, id синтетические).
fs.writeFileSync(
  bindingsPath,
  JSON.stringify([
    { type: 'light', room: 'кухня', deviceId: 'lamp-kitchen' },
    { type: 'light', room: 'коридор', deviceId: 'pano-corridor' },
    { type: 'light', room: '', phrase: 'пано', deviceId: 'pano-corridor' },
    { type: 'light', room: '', phrase: 'мха', deviceId: 'pano-corridor' },
    { type: 'light', room: '', phrase: 'подсветка мха', deviceId: 'pano-corridor' },
    { type: 'light', room: '', phrase: 'мох', deviceId: 'pano-corridor' },
    { type: 'light', room: 'кабинет', deviceId: 'lamp-office' },
  ]),
);
process.env.ALFRED_CONFIRMED_BINDINGS_FILE = bindingsPath;

const { alfredHandle, _setAlfredDepsForTests } = await import('../dist/alfred/service.js');
const { AlfredLiveExecutor, _setLiveExecutorForTests } = await import('../dist/alfred/live.js');
const { decide } = await import('../dist/alfred/policy.js');

const CATALOG = () => ({
  rooms: ['Кабинет', 'Коридор', 'Коридор второй этаж', 'Гостиная', 'Детская', 'Кухня'],
  devices: [
    { id: 'lamp-office', name: 'Свет', aliases: [], room: 'Кабинет', canPower: true },
    { id: 'cond-office', name: 'Кондиционер', aliases: [], room: 'Кабинет', canPower: true },
    { id: 'pano-corridor', name: 'Пано', aliases: ['подсветка мха', 'мох'], room: 'Коридор второй этаж', canPower: true },
    { id: 'lamp-kitchen', name: 'Кухня', aliases: [], room: 'Гостиная', canPower: true },
    { id: 'child-main', name: 'Основной свет', aliases: [], room: 'Детская', canPower: true },
    { id: 'child-extra', name: 'Дополнительный свет', aliases: [], room: 'Детская', canPower: true },
    // Неоднозначный предмет: «торшер» есть в Кабинете и Гостиной — без
    // комнаты в метке непонятно, о чём речь.
    { id: 'torch-office', name: 'Торшер', aliases: ['торшер'], room: 'Кабинет', canPower: true },
    { id: 'torch-living', name: 'Торшер', aliases: ['торшер'], room: 'Гостиная', canPower: true },
  ],
});
const BINDINGS = JSON.parse(fs.readFileSync(bindingsPath, 'utf8'));

const pred = (action, slots = [], confidence = 0.97) => [{ action, slots, confidence }];
const dev = (value) => ({ entity: 'device', value, confidence: 0.98 });
const NOW = 1_700_000_000_000;

const runPolicy = (over = {}) =>
  decide({
    text: 'выключи музыку',
    predictions: pred('turn_off', []),
    stationRoom: 'Кабинет',
    catalog: CATALOG(),
    state: () => null,
    now: NOW,
    bindings: BINDINGS,
    ...over,
  });

// ---------- policy: медиа-интент ----------

test('медиа: «выключи музыку» при NLU turn_off без слота → честный отказ, не подстановка лампы', () => {
  // Адверсариально: NLU уверенно говорит turn_off без устройства — раньше
  // это уходило в passthrough no_device и live гасил свет из памяти цели.
  const d = runPolicy();
  assert.equal(d.kind, 'answer');
  assert.equal(d.outcome, 'rejected');
  assert.equal(d.text, 'Музыкой пока не управляю');
  assert.equal(d.deviceId, undefined, 'цели нет — свет не трогаем');
});

test('медиа: весь словарь владельца распознаётся (в т.ч. при пустом предсказании)', () => {
  const phrases = [
    'включи музыку',
    'выключи музыку',
    'поставь песню',
    'включи трек',
    'играй',
    'пауза',
    'продолжи',
    'следующая песня',
    'предыдущий трек',
    'громче',
    'погромче',
    'тише',
    'потише',
  ];
  for (const text of phrases) {
    for (const predictions of [[], pred('out_of_scope'), pred('turn_on', [dev('музыка')])]) {
      const d = runPolicy({ text, predictions });
      assert.equal(d.kind, 'answer', `«${text}» — медиа-интент до NLU`);
      assert.equal(d.outcome, 'rejected');
      assert.equal(d.text, 'Музыкой пока не управляю');
    }
  }
});

test('медиа не съедает световые команды: «включи мох» и «выключи свет в коридоре» резолвятся как раньше', () => {
  const a = runPolicy({ text: 'включи мох', predictions: pred('turn_on', [dev('мох')]) });
  assert.equal(a.kind, 'answer');
  assert.equal(a.deviceId, 'pano-corridor');
  const b = runPolicy({
    text: 'выключи свет в коридоре',
    predictions: pred('turn_off', [dev('свет'), { entity: 'room', value: 'коридоре', confidence: 0.98 }]),
  });
  assert.equal(b.kind, 'answer');
  assert.equal(b.deviceId, 'pano-corridor');
});

// ---------- policy: голый глагол ----------

test('голый глагол: действие из текста ДО NLU (адверсариальное out_of_scope не уводит в мозг)', () => {
  const cases = [
    ['включи', 'turn_on'],
    ['Включи', 'turn_on'],
    ['включить', 'turn_on'],
    ['выключи', 'turn_off'],
    ['Выключи', 'turn_off'],
    ['выключить', 'turn_off'],
    ['погаси', 'turn_off'],
    ['сделай светлее', 'turn_on'],
    ['Сделай светлее', 'turn_on'],
    ['сделай темнее', 'turn_off'],
  ];
  for (const [text, action] of cases) {
    // Два адверсария: out_of_scope (был в живом тесте) и пустое предсказание.
    for (const predictions of [[], pred('out_of_scope'), pred('turn_on')]) {
      const d = runPolicy({ text, predictions });
      assert.equal(d.kind, 'passthrough', `«${text}» — passthrough для подстановки цели`);
      assert.equal(d.reason, 'no_device');
      assert.equal(d.action, action, `«${text}» → ${action}`);
    }
  }
});

// ---------- policy: обратный порядок слов ----------

test('реверс: «подсветку мха включи» → Пано по фразовой привязке (два device-слота модели не мешают)', () => {
  // Реальная модель на реверсной фразе ставит ДВА device-слота ('подсветку',
  // 'мха') — без фразового пути это multi_device → эскалация в мозг.
  const d = runPolicy({
    text: 'подсветку мха включи',
    predictions: [{
      action: 'turn_on',
      slots: [dev('подсветку'), { entity: 'device', value: 'мха', confidence: 0.53 }],
      confidence: 0.99,
    }],
  });
  assert.equal(d.kind, 'answer');
  assert.equal(d.deviceId, 'pano-corridor');
  assert.equal(d.action, 'turn_on');
  assert.equal(d.via, 'confirmed_binding');
});

test('реверс: «свет в коридоре включи» → Пано по room-привязке, не лампа Кабинета', () => {
  // Слот комнаты модель в реверсе ставит уверенно (0.997 в живом прогоне).
  const d = runPolicy({
    text: 'свет в коридоре включи',
    predictions: pred('turn_on', [dev('свет'), { entity: 'room', value: 'коридоре', confidence: 0.99 }]),
  });
  assert.equal(d.kind, 'answer');
  assert.equal(d.deviceId, 'pano-corridor');
  assert.equal(d.action, 'turn_on');
});

test('реверс: «свет включи» — как «включи свет»: лампа Кабинета (комната станции)', () => {
  const d = runPolicy({ text: 'свет включи', predictions: pred('turn_on', [dev('свет')]) });
  assert.equal(d.kind, 'answer');
  assert.equal(d.deviceId, 'lamp-office');
});

test('реверс: «музыку выключи» — медиа-гвард раньше фразового пути', () => {
  const d = runPolicy({ text: 'музыку выключи', predictions: [] });
  assert.equal(d.outcome, 'rejected');
  assert.equal(d.text, 'Музыкой пока не управляю');
});

test('реверс: «подсветку мха выключи» → Пано, turn_off (сплит действия в regex)', () => {
  // Адверсариально: NLU-голова деградировала до turn_on (инцидент 26.11),
  // глагол текста в реверсе авторитетнее — phrase.action побеждает.
  const d = runPolicy({
    text: 'подсветку мха выключи',
    predictions: pred('turn_on', [dev('подсветку')]),
  });
  assert.equal(d.kind, 'answer');
  assert.equal(d.deviceId, 'pano-corridor');
  assert.equal(d.action, 'turn_off');
});

test('реверс: ASR-пунктуация «Подсветку мха, включи» не ломает привязку (norm вычищает)', () => {
  const d = runPolicy({ text: 'Подсветку мха, включи', predictions: pred('turn_on', []) });
  assert.equal(d.kind, 'answer');
  assert.equal(d.deviceId, 'pano-corridor');
  assert.equal(d.action, 'turn_on');
});

// ---------- service: live-исполнение с файлом привязок (как в проде) ----------

// Новый экземпляр на тест с управляемыми часами: confirmed-кэш/last_target
// не переносятся, TTL памяти цели проверяем тиканием часов.
const {withMockHa} = await import('./alfred-ha-fixture.mjs');

function makeLive(opts = {}) {
  const actionCalls = [];
  let clock = opts.start ?? NOW;
  const live = new AlfredLiveExecutor(withMockHa({
    cfg: {
      stations: ['st-48-x', 'st-79-x'],
      devices: ['lamp-office', 'pano-corridor', 'lamp-kitchen', 'torch-office'],
      actionTimeoutMs: 100,
      readbackTimeoutMs: 60,
      readbackBudgetMs: 120,
      readbackAttempts: 2,
      readbackBackoffMs: 10,
      pendingTtlMs: 10_000,
      stateTtlMs: 300_000,
      lastTargetTtlMs: 480_000,
      ...opts.cfg,
    },
    action: async (id, onOff) => {
      actionCalls.push([id, onOff]);
      return { accepted: true, unreachable: false };
    },
    readback: async () => ({ on: actionCalls.at(-1)?.[1] === 'on', offline: false, at: clock }),
    now: () => clock,
    auditFn: () => {},
  }));
  _setLiveExecutorForTests(live);
  return { actionCalls, tick: (ms) => { clock += ms; } };
}

let predictMap = {};
const predictTexts = [];
_setAlfredDepsForTests({
  predict: async (text) => {
    predictTexts.push(text);
    return predictMap[text] ?? [];
  },
  catalog: CATALOG(),
  state: () => null,
  now: () => Date.now(),
});

const st48 = { id: 48, device: 'st-48-x', key_hash: null, agent_id: null, name: null, room: 'Кабинет', alfred_mode: 'live', created_at: 0, updated_at: 0 };
const st79 = { ...st48, id: 79, device: 'st-79-x', room: 'Детская' };
const stDry = { ...st48, id: 90, device: 'st-90-x', alfred_mode: 'dry_run' };
const stShadow = { ...st48, id: 91, device: 'st-91-x', alfred_mode: 'shadow' };

const MOSS_LABEL = 'мох';

test('live: сценарий владельца — «включи мох» → «включи» (память, короткая озвучка) → «выключи»', async () => {
  predictMap = { 'включи мох': pred('turn_on', [dev('мох')]) };
  const { actionCalls } = makeLive();

  const r1 = await alfredHandle({ station: st48, text: 'включи мох' });
  assert.equal(r1.text, 'Включаю');
  assert.equal(r1.decision.outcome, 'executed');
  assert.equal(actionCalls.length, 1);

  // Память цели свежая, состояние подтверждено → без POST и без probe:
  // честный no-op с фиксированным текстом, мгновенно.
  predictTexts.length = 0;
  const r2 = await alfredHandle({ station: st48, text: 'включи' });
  assert.equal(r2.handled, true);
  assert.equal(r2.decision.deviceId, 'pano-corridor', 'цель — из памяти');
  assert.equal(r2.decision.via, 'last_target');
  assert.equal(r2.decision.action, 'turn_on');
  assert.equal(r2.decision.outcome, 'no_op', 'мох уже включён — мутации нет');
  assert.equal(r2.text, 'Уже горит');
  assert.equal(actionCalls.length, 1, 'повторный POST не отправлялся');

  const r3 = await alfredHandle({ station: st48, text: 'выключи' });
  assert.equal(r3.handled, true);
  assert.equal(r3.decision.deviceId, 'pano-corridor');
  assert.equal(r3.decision.action, 'turn_off');
  assert.equal(r3.decision.outcome, 'executed');
  // Мох один во всём доме: без комнаты понятно, реплика короткая —
  // ровно то, что просил владелец после «Выключил мох. Коридор. Второй этаж».
  assert.equal(r3.text, `Выключила ${MOSS_LABEL}`);
  assert.equal(actionCalls.length, 2);
  assert.deepEqual(actionCalls[1], ['pano-corridor', 'off'], 'голый «выключи» гасит мох, не лампу');
});

test('live: неоднозначный предмет — комнате в метке есть место, иначе реплика не о чём', async () => {
  // «Торшер» есть в Кабинете и Гостиной: «Выключила торшер» без комнаты
  // непонятно; метка получает комнату решения. Путь с уникальным мхом
  // при этом остаётся коротким.
  predictMap = { 'включи торшер': pred('turn_on', [dev('торшер')]) };
  const { actionCalls } = makeLive();

  const r1 = await alfredHandle({ station: st48, text: 'включи торшер' });
  assert.equal(r1.text, 'Включаю', 'прямой путь — прежний фиксированный глагол');
  assert.equal(r1.decision.deviceId, 'torch-office', 'комната станции Кабинет разбирает неоднозначность');

  const r2 = await alfredHandle({ station: st48, text: 'выключи' });
  assert.equal(r2.decision.via, 'last_target');
  assert.equal(r2.text, 'Выключила торшер в комнате «Кабинет»');
  assert.deepEqual(actionCalls, [['torch-office', 'on'], ['torch-office', 'off']]);
});

test('live: голый глагол без памяти → эскалация в мозг, без угадывания', async () => {
  predictMap = {};
  const { actionCalls } = makeLive();
  const r = await alfredHandle({ station: st48, text: 'выключи' });
  assert.equal(r.handled, false, 'нет памяти — прежний раннер (мозг)');
  assert.equal(r.reason, 'no_device');
  assert.equal(actionCalls.length, 0);
});

test('live: память живёт в окне 8 минут и умирает после', async () => {
  predictMap = { 'включи мох': pred('turn_on', [dev('мох')]) };
  const { actionCalls, tick } = makeLive();
  await alfredHandle({ station: st48, text: 'включи мох' });

  tick(7 * 60_000); // 7 минут — внутри окна (state уже протух, probe обновит)
  const r2 = await alfredHandle({ station: st48, text: 'выключи' });
  assert.equal(r2.handled, true, '7 минут — память ещё жива');
  assert.equal(r2.decision.deviceId, 'pano-corridor');
  assert.equal(r2.decision.outcome, 'executed');

  // Окно считается от ПОСЛЕДНЕГО применения: голый глагол продлевает память
  // (это «недавно использованная цель», а не «цель последней фразы»).
  tick(8.5 * 60_000); // 8.5 минут от последнего применения — за окном
  const r3 = await alfredHandle({ station: st48, text: 'выключи' });
  assert.equal(r3.handled, false, 'за окном от последнего применения — памяти нет, в мозг');
  assert.equal(actionCalls.length, 2);
});

test('live: память станции не подтекает на другую станцию', async () => {
  predictMap = { 'включи мох': pred('turn_on', [dev('мох')]) };
  const { actionCalls } = makeLive();
  await alfredHandle({ station: st48, text: 'включи мох' });
  const r = await alfredHandle({ station: st79, text: 'выключи' });
  assert.equal(r.handled, false, 'у «Детской» своей памяти нет — в мозг');
  assert.equal(actionCalls.length, 1, 'мутаций на чужую цель нет');
});

// ---------- service: медиа не гасит свет ----------

test('live: «выключи музыку» после «включи мох» — свет не трогает, память сохраняет', async () => {
  predictMap = {
    'включи мох': pred('turn_on', [dev('мох')]),
    'выключи музыку': pred('turn_off', []), // адверсариально: NLU требует выключить
  };
  const { actionCalls } = makeLive();
  await alfredHandle({ station: st48, text: 'включи мох' });
  assert.equal(actionCalls.length, 1);

  const r2 = await alfredHandle({ station: st48, text: 'выключи музыку' });
  assert.equal(r2.handled, true);
  assert.equal(r2.text, 'Музыкой пока не управляю');
  assert.equal(r2.decision.outcome, 'rejected');
  assert.equal(actionCalls.length, 1, 'музыка не гасит свет');
  assert.ok(r2.ms < 50, 'медиа — ответ без исполнения, десятки миллисекунд');

  // Память пережила медиа-ответ: следующий голый глагол всё ещё про мох.
  const r3 = await alfredHandle({ station: st48, text: 'выключи' });
  assert.equal(r3.decision.deviceId, 'pano-corridor', 'память цели не сброшена медиа-ответом');
  assert.equal(actionCalls.length, 2);
  assert.deepEqual(actionCalls[1], ['pano-corridor', 'off']);
});

test('live: «Подсветку мха включи» (реверс) исполняет Пано по фразовой привязке', async () => {
  predictMap = {
    'Подсветку мха включи': [{
      action: 'turn_on',
      slots: [dev('подсветку'), { entity: 'device', value: 'мха', confidence: 0.53 }],
      confidence: 0.99,
    }],
  };
  const { actionCalls } = makeLive();
  const r = await alfredHandle({ station: st48, text: 'Подсветку мха включи' });
  assert.equal(r.handled, true);
  assert.equal(r.text, 'Включаю');
  assert.equal(r.decision.deviceId, 'pano-corridor');
  assert.equal(r.decision.via, 'confirmed_binding');
  assert.deepEqual(actionCalls, [['pano-corridor', 'on']]);
});

// ---------- service: обращение «Алиса» ----------

test('live: «Алиса» и «Алиса, ты кто» — дежурный ответ без NLU и мутаций', async () => {
  predictMap = {};
  const { actionCalls } = makeLive();
  for (const text of ['Алиса', 'Алиса, ты кто', 'Алиса?']) {
    predictTexts.length = 0;
    const r = await alfredHandle({ station: st48, text });
    assert.equal(r.handled, true);
    assert.equal(r.text, 'Я Алиса. Слушаю');
    assert.equal(r.decision.outcome, 'no_op');
    assert.equal(r.ms, 0, 'строчные проверки, без каталога/модели');
    assert.equal(predictTexts.length, 0, 'NLU не вызывался');
    assert.equal(actionCalls.length, 0, 'мутаций нет');
  }
});

test('live: «Алиса, включи мох» — префикс снят, команда исполнена', async () => {
  predictMap = { 'включи мох': pred('turn_on', [dev('мох')]) };
  const { actionCalls } = makeLive();
  const r = await alfredHandle({ station: st48, text: 'Алиса, включи мох' });
  assert.equal(r.handled, true);
  assert.equal(r.text, 'Включаю');
  assert.equal(r.decision.deviceId, 'pano-corridor');
  assert.deepEqual(actionCalls, [['pano-corridor', 'on']]);
  assert.ok(predictTexts.includes('включи мох'), 'NLU получил команду без префикса');
});

test('live: «Алиса, выключи музыку» — медиа-ответ, свет не трогаем', async () => {
  predictMap = {};
  const { actionCalls } = makeLive();
  const r = await alfredHandle({ station: st48, text: 'Алиса, выключи музыку' });
  assert.equal(r.text, 'Музыкой пока не управляю');
  assert.equal(actionCalls.length, 0);
});

test('dry_run: «Алиса» — тот же дежурный ответ (без мозга, без мутаций)', async () => {
  predictMap = {};
  makeLive();
  const r = await alfredHandle({ station: stDry, text: 'Алиса' });
  assert.equal(r.handled, true);
  assert.equal(r.text, 'Я Алиса. Слушаю');
});

test('shadow: «Алиса, включи мох» — префикс снят и для теневого расчёта', async () => {
  predictMap = { 'включи мох': pred('turn_on', [dev('мох')]) };
  makeLive();
  predictTexts.length = 0;
  const r = await alfredHandle({ station: stShadow, text: 'Алиса, включи мох' });
  assert.equal(r.handled, false, 'shadow не отвечает, только наблюдает');
  const { drainBackground } = await import('../dist/background.js');
  await drainBackground();
  assert.ok(predictTexts.includes('включи мох'), 'теневой NLU получил команду без префикса');
  assert.ok(!predictTexts.some((t) => t.includes('алиса')), 'префикс не дошёл до NLU');
});

test.after(() => {
  _setLiveExecutorForTests(null);
  _setAlfredDepsForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});
