import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Конфиг marker-only режима — до импортов dist (config.ts читает env на загрузке).
// dry_run маршрут здесь ВЫКЛЮЧЕН (нет DRYRUN_ROUTE_*): несовпадения обязаны
// уходить на прежний путь (Alfred → раннер), а не в изолированный handler.
process.env.MARKER_ENABLED = '1';
process.env.MARKER_STATION = 'kabinet';
process.env.MARKER_AGENT = 'home';
process.env.MARKER_PHRASE = 'проверочный мармелад семь';
process.env.MARKER_UPSTREAM = 'http://127.0.0.1:4291/v1';
process.env.MARKER_KEY = 'marker-test-key-not-a-secret';
process.env.MARKER_TIMEOUT_MS = '700';

const { db } = await import('../dist/db.js');
const { hashStationKey } = await import('../dist/auth.js');
const { _setAlfredDepsForTests } = await import('../dist/alfred/service.js');
const { config } = await import('../dist/config.js');
const { loadSecrets } = await import('../dist/secrets.js');
const { BUILTIN_STATION_STATUS } = await import('../dist/mcp/builtins.js');
const { MARKER_NEUTRAL, assertMarkerConfig } = await import('../dist/marker.js');

const UPSTREAM_ANSWER = 'Ответ изолированного обработчика .207.';
const FILE_KEY = 'marker-file-key-from-secrets';

/**
 * Marker-only режим. Spy-программа:
 *  - auth: без/с чужим ключом → 401, upstream не вызывался;
 *  - точная нормализованная фраза от authenticated Кабинета + agent:home →
 *    ровно один вызов фиксированного upstream .207 с тестовым ключом; ответ —
 *    ОТ upstream, не с входа; trace marker.ok на входе; раннер/LLM/инструменты/
 *    Alfred/сеть мимо upstream — 0;
 *  - ВСЕ несовпадения на прежнем пути без изменений: обычный текст Кабинета,
 *    прочая модель Кабинета, Детская с маркерной фразой → раннер/прокси,
 *    upstream 0;
 *  - сбой upstream (HTTP 500/таймаут/пустой ответ) → только маркер получает
 *    нейтральную ошибку, без fallback и мутаций;
 *  - ключ из файла секретов; в audit не светится;
 *  - boot-assert: https или loopback http, иначе не стартует (TLS).
 */

// --- агенты и станции ---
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
let upstreamCalls = [];
let upstreamMode = 'ok'; // ok | http500 | hang | empty
let llmCalls = 0;
let llmScript = () => ({ content: 'ответ модели' });
let alfredPredicts = 0;

function resetMocks() {
  spy = { smart_home: [], station_status: [] };
  networkAttempts = [];
  upstreamCalls = [];
  upstreamMode = 'ok';
  llmCalls = 0;
  llmScript = () => ({ content: 'ответ модели' });
  alfredPredicts = 0;
  BUILTIN_STATION_STATUS.call = async (args) => (spy.station_status.push(args), { ok: true, ms: 1, text: 'громкость 40%' });
  _setAlfredDepsForTests({
    predict: async () => {
      alfredPredicts++;
      return [{ action: 'turn_on', slots: [], confidence: 0.97 }];
    },
    catalog: { rooms: ['Кабинет'], devices: [] },
    state: () => null,
  });
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1:4291')) {
      upstreamCalls.push({ url: u, headers: opts.headers, body: JSON.parse(opts.body ?? '{}') });
      if (upstreamMode === 'http500') return new Response('upstream boom', { status: 500 });
      if (upstreamMode === 'hang') {
        return new Promise((_res, rej) => {
          opts.signal?.addEventListener('abort', () => rej(new DOMException('The operation was aborted.', 'AbortError')));
        });
      }
      if (upstreamMode === 'empty') {
        return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] });
      }
      return Response.json({
        choices: [{ index: 0, message: { role: 'assistant', content: UPSTREAM_ANSWER }, finish_reason: 'stop' }],
      });
    }
    if (!u.startsWith('http://mock.invalid')) {
      networkAttempts.push(u);
      return new Response('unexpected network', { status: 500 });
    }
    llmCalls++;
    const body = JSON.parse(opts.body ?? '{}');
    const step = llmScript(body, llmCalls) ?? { content: 'ответ модели' };
    if (body.stream) {
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: step.content ?? '' } }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    return Response.json({ choices: [{ message: { content: step.content ?? null, tool_calls: step.tool_calls } }] });
  };
}
function restoreMocks() {
  BUILTIN_STATION_STATUS.call = savedCalls.station_status;
  globalThis.fetch = savedFetch;
  _setAlfredDepsForTests(null);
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

async function postRaw(port, key, payload, authHeader) {
  const http = await import('node:http');
  return new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json' };
    if (authHeader !== null && authHeader !== undefined) headers.Authorization = authHeader;
    else if (key) headers.Authorization = `Bearer ${key}`;
    const req = http.request(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(payload));
  });
}
const chat = (text, model = 'agent:home', stream = false, extra = {}) => ({
  model, stream, messages: [{ role: 'system', content: 'bridge default' }, { role: 'user', content: text }], ...extra,
});
const lastAudit = (event) =>
  db.prepare('select meta from audit where event=? order by id desc limit 1').get(event)?.meta;
const auditCount = (event) => db.prepare('select count(*) n from audit where event=?').get(event).n;

test('auth: без ключа и с чужим ключом → 401, upstream не вызывался', async () => {
  resetMocks();
  try {
    await withApp(async (port) => {
      const r1 = await postRaw(port, null, chat('проверочный мармелад семь'), null);
      assert.equal(r1.status, 401);
      const r2 = await postRaw(port, null, chat('проверочный мармелад семь'), 'Bearer sk-station-kabinet-deadbeefdeadbeef');
      assert.equal(r2.status, 401);
      assert.equal(upstreamCalls.length, 0);
      assert.equal(llmCalls, 0);
    });
  } finally {
    restoreMocks();
  }
});

test('marker: точная фраза Кабинета → ровно один вызов upstream .207, ответ ОТ upstream', async () => {
  resetMocks();
  const key = insertStation('kabinet', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('проверочный мармелад семь'));
      assert.equal(r.status, 200);
      const body = JSON.parse(r.body);
      assert.equal(body.choices[0].message.content, UPSTREAM_ANSWER, 'ответ сформирован upstream, не входом');
      assert.equal(body.model, 'agent:home');
      assert.equal(body.agent_meta.marker.outcome, 'ok');
      assert.equal(upstreamCalls.length, 1);
      const call = upstreamCalls[0];
      assert.equal(call.url, 'http://127.0.0.1:4291/v1/chat/completions');
      assert.equal(call.headers.Authorization, 'Bearer marker-test-key-not-a-secret');
      assert.equal(call.body.model, 'agent:home');
      assert.equal(call.body.stream, false);
      assert.equal(call.body.messages.at(-1).content, 'проверочный мармелад семь', 'реальная фраза передана на .207');
      assert.equal(llmCalls, 0, 'раннер/LLM не вызывались');
      assert.equal(spy.station_status.length, 0);
      assert.equal(alfredPredicts, 0, 'маркер раньше Alfred');
      assert.deepEqual(networkAttempts, []);
      const meta = JSON.parse(lastAudit('marker.ok'));
      assert.ok(meta.ms >= 0 && meta.upstream === 'http://127.0.0.1:4291');
    });
  } finally {
    restoreMocks();
  }
});

test('marker: нормализация — регистр, ё/е, пунктуация, лишние пробелы', async () => {
  resetMocks();
  const key = insertStation('kabinet', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('  Проверочный Мармелад,  СЕМЬ! '));
      assert.equal(JSON.parse(r.body).choices[0].message.content, UPSTREAM_ANSWER);
      assert.equal(upstreamCalls.length, 1);
    });
  } finally {
    restoreMocks();
  }
});

test('marker: stream-ответ для старого voice-клиента (SSE + [DONE])', async () => {
  resetMocks();
  const key = insertStation('kabinet', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('проверочный мармелад семь', 'agent:home', true));
      assert.equal(r.status, 200);
      assert.match(r.headers['content-type'], /text\/event-stream/);
      const chunks = r.body.split('\n\n').filter((s) => s.startsWith('data: '));
      assert.ok(chunks.length >= 3);
      const first = JSON.parse(chunks[0].slice(6));
      assert.equal(first.choices[0].delta.content, UPSTREAM_ANSWER);
      assert.equal(chunks.at(-1), 'data: [DONE]');
      assert.equal(llmCalls, 0);
      assert.equal(upstreamCalls.length, 1);
    });
  } finally {
    restoreMocks();
  }
});

test('несовпадение: обычный текст Кабинета — прежний путь без изменений', async () => {
  resetMocks();
  const key = insertStation('kabinet', homeId, 'off');
  llmScript = () => ({ content: 'Обычный ответ Кабинету.' });
  const okBefore = auditCount('marker.ok');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('который час в кабинете'));
      assert.equal(JSON.parse(r.body).choices[0].message.content, 'Обычный ответ Кабинету.');
      assert.equal(llmCalls, 1, 'раннер вызван, как до включения маркера');
      assert.equal(upstreamCalls.length, 0, 'маркерный upstream не трогали');
      assert.equal(auditCount('marker.ok'), okBefore, 'marker-trace не появился');
    });
  } finally {
    restoreMocks();
  }
});

test('несовпадение: почти маркер (одно слово иначе) — прежний путь', async () => {
  resetMocks();
  const key = insertStation('kabinet', homeId, 'off');
  llmScript = () => ({ content: 'Обычный ответ Кабинету.' });
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('проверочный мармелад восемь'));
      assert.equal(JSON.parse(r.body).choices[0].message.content, 'Обычный ответ Кабинету.');
      assert.equal(llmCalls, 1);
      assert.equal(upstreamCalls.length, 0);
    });
  } finally {
    restoreMocks();
  }
});

test('несовпадение: маркерная фраза от Детской — прежний путь', async () => {
  resetMocks();
  const key = insertStation('detskaya', homeId, 'off');
  llmScript = () => ({ content: 'Ответ для детской.' });
  const okBefore = auditCount('marker.ok');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('проверочный мармелад семь'));
      assert.equal(JSON.parse(r.body).choices[0].message.content, 'Ответ для детской.');
      assert.equal(llmCalls, 1);
      assert.equal(upstreamCalls.length, 0);
      assert.equal(auditCount('marker.ok'), okBefore, 'marker-trace не появился');
    });
  } finally {
    restoreMocks();
  }
});

test('несовпадение: маркерная фраза с прочей моделью Кабинета — прокси в LiteLLM', async () => {
  resetMocks();
  const key = insertStation('kabinet', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('проверочный мармелад семь', 'op-glm-5.3-flash'));
      assert.equal(r.status, 200);
      assert.equal(llmCalls, 1, 'прозрачный прокси, маркер только для agent:home');
      assert.equal(upstreamCalls.length, 0);
    });
  } finally {
    restoreMocks();
  }
});

test('сбой: upstream HTTP 500 → только маркер получает нейтральную ошибку', async () => {
  resetMocks();
  upstreamMode = 'http500';
  const key = insertStation('kabinet', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('проверочный мармелад семь'));
      assert.equal(r.status, 200);
      const body = JSON.parse(r.body);
      assert.equal(body.choices[0].message.content, MARKER_NEUTRAL);
      assert.equal(body.agent_meta.marker.outcome, 'error');
      assert.equal(llmCalls, 0, 'fallback в раннер запрещён');
      assert.equal(spy.station_status.length, 0);
      assert.equal(upstreamCalls.length, 1);
      const meta = JSON.parse(lastAudit('marker.error'));
      assert.match(meta.reason, /HTTP 500/);
    });
  } finally {
    restoreMocks();
  }
});

test('сбой: таймаут upstream → нейтральная ошибка маркера', async () => {
  resetMocks();
  upstreamMode = 'hang';
  const key = insertStation('kabinet', homeId, 'off');
  const t0 = Date.now();
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('проверочный мармелад семь'));
      assert.ok(Date.now() - t0 >= 650, 'дождались таймаута ~700мс');
      assert.equal(JSON.parse(r.body).choices[0].message.content, MARKER_NEUTRAL);
      assert.equal(llmCalls, 0);
      const meta = JSON.parse(lastAudit('marker.error'));
      assert.match(meta.reason, /timeout 700ms/);
    });
  } finally {
    restoreMocks();
  }
});

test('сбой: пустой content upstream → нейтральная ошибка маркера', async () => {
  resetMocks();
  upstreamMode = 'empty';
  const key = insertStation('kabinet', homeId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('проверочный мармелад семь'));
      assert.equal(JSON.parse(r.body).choices[0].message.content, MARKER_NEUTRAL);
      assert.equal(llmCalls, 0);
    });
  } finally {
    restoreMocks();
  }
});

test('ключ из файла секретов (mcp.env), если нет в env; в audit не светится', async () => {
  resetMocks();
  const key = insertStation('kabinet', homeId, 'off');
  fs.writeFileSync(config.secretsFile, `MARKER_KEY=${FILE_KEY}\n`, { mode: 0o600 });
  const savedEnvKey = config.markerKey;
  config.markerKey = '';
  loadSecrets();
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('проверочный мармелад семь'));
      assert.equal(JSON.parse(r.body).choices[0].message.content, UPSTREAM_ANSWER);
      assert.equal(upstreamCalls.length, 1);
      assert.equal(upstreamCalls[0].headers.Authorization, `Bearer ${FILE_KEY}`);
      const auditRow = db.prepare("select meta from audit where event='marker.ok' order by id desc limit 1").get();
      assert.ok(!auditRow?.meta?.includes(FILE_KEY), 'ключ не попал в audit');
    });
  } finally {
    config.markerKey = savedEnvKey;
    fs.rmSync(config.secretsFile, { force: true });
    loadSecrets();
    restoreMocks();
  }
});

test('boot-assert: не-TLS/не-loopback upstream → бросает; loopback и https — ок', () => {
  const savedUpstream = config.markerUpstream;
  try {
    config.markerUpstream = 'http://192.168.88.207:4291/v1';
    assert.throws(() => assertMarkerConfig(), /TLS|loopback/);
    config.markerUpstream = 'https://mac-mini-yaroslav.tail674072.ts.net:8443/v1';
    assert.doesNotThrow(() => assertMarkerConfig());
    config.markerUpstream = 'http://127.0.0.1:4291/v1';
    assert.doesNotThrow(() => assertMarkerConfig());
  } finally {
    config.markerUpstream = savedUpstream;
  }
});

test('boot-assert: без фразы или без upstream → бросает; выключенный маркер — ок', () => {
  const saved = { upstream: config.markerUpstream, phrase: config.markerPhrase, enabled: config.markerEnabled };
  try {
    config.markerPhrase = '';
    assert.throws(() => assertMarkerConfig(), /MARKER_PHRASE/);
    config.markerPhrase = 'проверочный мармелад семь';
    config.markerUpstream = '';
    assert.throws(() => assertMarkerConfig(), /MARKER_UPSTREAM/);
    config.markerEnabled = false;
    config.markerUpstream = 'http://192.168.88.207:4291/v1';
    assert.doesNotThrow(() => assertMarkerConfig());
  } finally {
    config.markerUpstream = saved.upstream;
    config.markerPhrase = saved.phrase;
    config.markerEnabled = saved.enabled;
  }
});
