import test from 'node:test';
import assert from 'node:assert/strict';

// ЭТАП 1 lanes-mcp: lane-гейт в routes/data.ts. Конфиг до импортов dist:
//  - kabinet: классификатор + сервис-канал включены;
//  - service-off-st: классификатор включён, СЕРВИС-КАНАЛ ВЫКЛЮЧЕН (рубильник);
//  - detskaya: не в списках — гейт инертен, прежний путь.
process.env.LANES_CLASSIFIER_STATIONS = '192.168.88.48-5555,192.168.88.99-5555';
process.env.YANDEX_SERVICE_STATIONS = '192.168.88.48-5555';

const { db } = await import('../dist/db.js');
const { hashStationKey } = await import('../dist/auth.js');
const { _setAlfredDepsForTests } = await import('../dist/alfred/service.js');
const { executeYandexService, _setYandexServiceDepsForTests } = await import('../dist/lanes/yandex-service.js');
const { BUILTIN_STATION_STATUS } = await import('../dist/mcp/builtins.js');

db.prepare(
  "insert into agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock',?,3,12000,250,1,0,0)",
).run(JSON.stringify(['builtin__smart_home', 'builtin__home', 'builtin__station_status']));
const homeId = db.prepare("select id from agents where slug='home'").get().id;

function insertStation(device, agentId, mode = 'off') {
  const key = `sk-station-${device}-testkey1234567890`;
  db.prepare(
    'insert or ignore into stations(device,key_hash,room,alfred_mode,agent_id,created_at,updated_at) values(?,?,?,?,?,0,0)',
  ).run(device, hashStationKey(key), null, mode, agentId);
  return key;
}

// --- spies ---
const savedCalls = {
  station_status: BUILTIN_STATION_STATUS.call,
};
const savedFetch = globalThis.fetch;
let spy = { smart_home: [], station_status: [] };
let networkAttempts = [];
let llmCalls = 0;
let llmScript = () => ({ content: 'ответ мозга' });
let facadeCalls = []; // вызовы executeYandexService (перехват уровня роута)
let resolveCalls = [];
// Состояние мок-станции (реальные формы кадров midi gen2, 2026-11-27):
// playing, volume в %, track — загруженный трек (false/undefined = idle).
let mockStation = { playing: true, volume: 40, track: 'Move', seq: 0 };

function resetMocks() {
  spy = { smart_home: [], station_status: [] };
  networkAttempts = [];
  llmCalls = 0;
  llmScript = () => ({ content: 'ответ мозга' });
  facadeCalls = [];
  resolveCalls = [];
  mockStation = { playing: true, volume: 40, track: 'Move', seq: 0 };
  BUILTIN_STATION_STATUS.call = async (args) => (spy.station_status.push(args), { ok: true, ms: 1, text: 'громкость 40%' });
  _setAlfredDepsForTests({
    predict: async () => [{ action: 'turn_on', slots: [], confidence: 0.97 }],
    catalog: { rooms: ['Кабинет'], devices: [] },
    state: () => null,
  });
  // Фасад с подменённым транспортом: семантика glagolExchange (ping-читатель
  // → команда по state-кадру → кадр-доказательство), мок-станция меняет
  // состояние по применённой команде, как живая.
  _setYandexServiceDepsForTests({
    resolveStationByIp: async (ip) => {
      resolveCalls.push(ip);
      return { station: { name: 'Кабинет', deviceId: 'U008' }, token: 'jwt-target', hasToken: true };
    },
    exchange: async (ip, token, opts) => {
      assert.equal(opts.initial?.command, 'ping', 'обмен начинается с ping-читателя');
      const sent = [opts.initial];
      const frames = [];
      const stateMsg = () => ({
        status: 'SUCCESS',
        state: {
          playing: mockStation.playing,
          volume: mockStation.volume / 100,
          playerState: mockStation.track ? { title: mockStation.track, duration: 200 } : false,
          aliceState: 'IDLE',
        },
      });
      const apply = (payload) => {
        const c = payload?.command;
        if (c === 'setVolume') mockStation.volume = Math.round(payload.volume * 100);
        else if (c === 'play') mockStation.playing = true;
        else if (c === 'stop') mockStation.playing = false;
        else if (c === 'next' || c === 'prev') mockStation.track = `T${++mockStation.seq}`;
        else if (c === 'serverAction') {
          mockStation.playing = true;
          mockStation.track = mockStation.track || 'T1';
        }
      };
      const step = () => {
        const msg = stateMsg();
        frames.push(msg);
        if (opts.stopOn?.(msg)) return true;
        const next = opts.onFrame?.(msg);
        if (next !== undefined) { sent.push(next); apply(next); }
        return false;
      };
      for (let i = 0; i < 5; i++) if (step()) return { sent, frames, ms: 5 };
      return { sent, frames, ms: 5 };
    },
  });
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (!u.startsWith('http://mock.invalid')) {
      networkAttempts.push(u);
      return new Response('unexpected network', { status: 500 });
    }
    llmCalls++;
    const body = JSON.parse(opts.body ?? '{}');
    const step = llmScript(body, llmCalls) ?? { content: 'ответ мозга' };
    return Response.json({ choices: [{ message: { content: step.content ?? null, tool_calls: step.tool_calls } }] });
  };
}
function restoreMocks() {
  BUILTIN_STATION_STATUS.call = savedCalls.station_status;
  globalThis.fetch = savedFetch;
  _setAlfredDepsForTests(null);
  _setYandexServiceDepsForTests(null);
}

async function withApp(fn) {
  const express = (await import('express')).default;
  const { dataRouter } = await import('../dist/routes/data.js');
  const app = express();
  app.use(express.json());
  app.use(dataRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    await fn(server.address().port);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function postRaw(port, key, payload) {
  const http = await import('node:http');
  return new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(payload));
  });
}
const chat = (text, model = 'agent:home', stream = false) => ({
  model, stream, messages: [{ role: 'user', content: text }],
});
const lastAudit = (event) =>
  db.prepare('select meta from audit where event=? order by id desc limit 1').get(event)?.meta;
const auditCount = (event) => db.prepare('select count(*) n from audit where event=?').get(event).n;

// Шпион на уровне фасада: засечь вызовы executeYandexService невозможно
// напрямую (роут импортирует функцию), поэтому считаем через resolveCalls.

test('lanes-гейт: «включи музыку» → фасад (play), Альфред/мозг/LLM не звались', async () => {
  resetMocks();
  mockStation = { playing: false, volume: 40, track: 'Move', seq: 0 }; // очередь на паузе
  const key = insertStation('192.168.88.48-5555', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('включи музыку'));
      assert.equal(r.status, 200);
      const body = JSON.parse(r.body);
      assert.equal(body.model, 'agent:home');
      assert.match(body.choices[0].message.content, /Играю/);
      assert.equal(body.agent_meta.lanes.intent, 'media.play');
      assert.equal(body.agent_meta.lanes.outcome, 'executed');
      assert.equal(llmCalls, 0, 'мозг/LLM не вызывался');
      assert.equal(resolveCalls.length, 1, 'один заход в транспорт');
      const meta = JSON.parse(lastAudit('lanes.turn'));
      assert.equal(meta.lane, 'yandex_service');
      assert.equal(meta.intent, 'media.play');
      const svc = JSON.parse(lastAudit('lanes.yandex_service'));
      assert.equal(svc.outcome, 'executed');
    });
  } finally {
    restoreMocks();
  }
});

test('lanes-гейт: «пауза» → фасад pause; «выключи музыку» → stop, свет не тронут', async () => {
  resetMocks();
  const key = insertStation('192.168.88.48-5555', homeId, 'off');
  try {
    await withApp(async (port) => {
      const p = await postRaw(port, key, chat('пауза'));
      assert.match(JSON.parse(p.body).choices[0].message.content, /Пауза/);
      assert.equal(JSON.parse(p.body).agent_meta.lanes.intent, 'media.pause');

      // между ходами музыка снова заиграла (жизнь станции не наша забота)
      mockStation.playing = true;
      const s = await postRaw(port, key, chat('выключи музыку'));
      const body = JSON.parse(s.body);
      assert.match(body.choices[0].message.content, /Остановила музыку/);
      assert.equal(body.agent_meta.lanes.intent, 'media.stop');
    });
  } finally {
    restoreMocks();
  }
});

test('lanes-гейт: «громче» → volume.adjust +10 с read → set → readback', async () => {
  resetMocks();
  const key = insertStation('192.168.88.48-5555', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('громче'));
      const body = JSON.parse(r.body);
      assert.equal(body.agent_meta.lanes.intent, 'volume.adjust');
      assert.equal(body.agent_meta.lanes.outcome, 'executed');
      assert.match(body.choices[0].message.content, /Громкость 50/);
      assert.equal(llmCalls, 0);
    });
  } finally {
    restoreMocks();
  }
});

test('lanes-гейт: «включи мох» → home → прежний путь (Альфред→мозг), фасад не звался', async () => {
  resetMocks();
  const key = insertStation('192.168.88.48-5555', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('включи мох'));
      const body = JSON.parse(r.body);
      assert.ok(!/Играю|Пауза|Громкость/.test(body.choices[0].message.content), 'не перехвачено сервис-каналом');
      assert.equal(llmCalls, 1, 'не распознано Альфредом (off) → мозг, как до правок');
      assert.equal(resolveCalls.length, 0, 'сервис-канал не тронут');
      const meta = JSON.parse(lastAudit('lanes.turn'));
      assert.equal(meta.lane, 'home');
    });
  } finally {
    restoreMocks();
  }
});

test('lanes-гейт: «что со светом» → general → прежний путь (мозг)', async () => {
  resetMocks();
  const key = insertStation('192.168.88.48-5555', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('что со светом'));
      assert.equal(llmCalls, 1, 'вопрос — в мозг, как до правок');
      assert.equal(resolveCalls.length, 0);
      assert.equal(JSON.parse(lastAudit('lanes.turn')).lane, 'general');
    });
  } finally {
    restoreMocks();
  }
});

test('lanes-гейт: рубильник канала — станция без YANDEX_SERVICE_STATIONS: классифицировано, но НЕ исполнено', async () => {
  resetMocks();
  const key = insertStation('192.168.88.99-5555', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('выключи музыку'));
      assert.ok(!/Остановила музыку/.test(JSON.parse(r.body).choices[0].message.content), 'канал выключен — не исполняем');
      assert.equal(llmCalls, 1, 'прежний путь без изменений');
      assert.equal(resolveCalls.length, 0, 'фасад не вызывался');
      const meta = JSON.parse(lastAudit('lanes.turn'));
      assert.equal(meta.lane, 'yandex_service', 'lane определён, исполнение выключено');
    });
  } finally {
    restoreMocks();
  }
});

test('lanes-гейт: станция вне списков — гейт инертен (off по умолчанию)', async () => {
  resetMocks();
  const key = insertStation('192.168.88.79-5555', homeId, 'off');
  const before = auditCount('lanes.turn');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('включи музыку'));
      assert.ok(!/Играю/.test(JSON.parse(r.body).choices[0].message.content));
      assert.equal(llmCalls, 1);
      assert.equal(resolveCalls.length, 0);
      assert.equal(auditCount('lanes.turn'), before, 'классификатор даже не логировался');
    });
  } finally {
    restoreMocks();
  }
});

test('lanes-гейт: таймер — честный отказ без вызова транспорта', async () => {
  resetMocks();
  const key = insertStation('192.168.88.48-5555', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('поставь таймер на пять минут'));
      const body = JSON.parse(r.body);
      assert.match(body.choices[0].message.content, /Таймерами/);
      assert.equal(body.agent_meta.lanes.outcome, 'rejected');
      assert.deepEqual(resolveCalls, [], 'транспорт не трогали вовсе');
      assert.equal(llmCalls, 0);
    });
  } finally {
    restoreMocks();
  }
});

test('lanes-гейт: clarify → вопрос без исполнения; ответ восстанавливает команду', async () => {
  resetMocks();
  const key = insertStation('192.168.88.48-5555', homeId, 'off');
  try {
    await withApp(async (port) => {
      const q = await postRaw(port, key, chat('включи'));
      const body = JSON.parse(q.body);
      assert.match(body.choices[0].message.content, /Что именно включить: музыку или свет/);
      assert.equal(body.agent_meta.lanes.lane, 'clarify');
      assert.equal(llmCalls, 0, 'вопрос задаём сами, без модели');
      assert.equal(resolveCalls.length, 0, 'ничего не исполняли');
      const meta = JSON.parse(lastAudit('lanes.turn'));
      assert.ok(meta.rule_ids.includes('guard.bare_verb'));

      // ответ-предмет → восстановленная команда → исполнение
      mockStation = { playing: false, volume: 40, track: 'Move', seq: 0 }; // очередь на паузе
      const a = await postRaw(port, key, chat('музыку'));
      const ab = JSON.parse(a.body);
      assert.match(ab.choices[0].message.content, /Играю/);
      assert.equal(ab.agent_meta.lanes.intent, 'media.play');
      assert.equal(ab.agent_meta.lanes.outcome, 'executed');
      const rMeta = JSON.parse(lastAudit('lanes.turn'));
      assert.equal(rMeta.restored_from, 'включи музыку', 'команда восстановлена, прав не создавали');
    });
  } finally {
    restoreMocks();
  }
});

test('lanes-гейт: мульти-команда → вопрос, ноль исполнения', async () => {
  resetMocks();
  const key = insertStation('192.168.88.48-5555', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('включи свет и музыку'));
      const body = JSON.parse(r.body);
      assert.match(body.choices[0].message.content, /Два действия/);
      assert.equal(llmCalls, 0);
      assert.equal(resolveCalls.length, 0);
    });
  } finally {
    restoreMocks();
  }
});

test('lanes-гейт: stream-ответ перехваченного хода (SSE + [DONE])', async () => {
  resetMocks();
  const key = insertStation('192.168.88.48-5555', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('пауза', 'agent:home', true));
      assert.equal(r.status, 200);
      assert.match(r.headers['content-type'], /text\/event-stream/);
      const chunks = r.body.split('\n\n').filter((s) => s.startsWith('data: '));
      assert.ok(chunks.length >= 3);
      assert.equal(JSON.parse(chunks[0].slice(6)).choices[0].delta.content, 'Пауза.');
      assert.equal(chunks.at(-1), 'data: [DONE]');
      assert.equal(llmCalls, 0);
    });
  } finally {
    restoreMocks();
  }
});

test('lanes-гейт: транзит транспорта недоступен → честный unavailable, без fallback в мозг', async () => {
  resetMocks();
  _setYandexServiceDepsForTests({
    resolveStationByIp: async () => ({ error: 'adb недоступен' }),
    exchange: async () => { throw new Error('не должен вызываться'); },
  });
  const key = insertStation('192.168.88.48-5555', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('включи музыку'));
      const body = JSON.parse(r.body);
      assert.match(body.choices[0].message.content, /Не смогла дотянуться/);
      assert.equal(body.agent_meta.lanes.outcome, 'unavailable');
      assert.equal(llmCalls, 0, 'мутации не было — нечего переигрывать в мозге');
    });
  } finally {
    restoreMocks();
  }
});
