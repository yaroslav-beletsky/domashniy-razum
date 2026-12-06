import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Конфиг маршрута — до импортов dist (config.ts читает env на загрузке модуля).
process.env.DRYRUN_ROUTE_ENABLED = '1';
process.env.DRYRUN_ROUTE_STATION = 'kabinet';
process.env.DRYRUN_ROUTE_AGENT = 'home';
process.env.DRYRUN_ROUTE_UPSTREAM = 'http://127.0.0.1:4191/v1';
process.env.DRYRUN_ROUTE_KEY = 'dryrun-test-key-not-a-secret';
process.env.DRYRUN_ROUTE_TIMEOUT_MS = '700';

const { db } = await import('../dist/db.js');
const { hashStationKey } = await import('../dist/auth.js');
const { _setAlfredDepsForTests } = await import('../dist/alfred/service.js');
const { config } = await import('../dist/config.js');
const { loadSecrets } = await import('../dist/secrets.js');
const { BUILTIN_STATION_STATUS } = await import('../dist/mcp/builtins.js');
const { DRYRUN_ROUTE_NEUTRAL, assertDryRunRouteConfig } = await import('../dist/dryrun-route.js');

const UPSTREAM_OK = 'Проверка: свет в кабинете — команда не отправлена.';
const FILE_KEY = 'dryrun-file-key-from-secrets';

/**
 * Адресный тестовый dry_run маршрут. Spy-программа:
 *  - auth: без/с чужим ключом → 401, upstream не вызывался;
 *  - одна привязка kabinet+agent:home → ровно один вызов фиксированного
 *    upstream с тестовым ключом; раннер, LLM (mock.invalid), инструменты,
 *    Alfred, любая сеть мимо upstream/LLM — 0;
 *  - stream/nonstream — корректный формат для старого voice-клиента;
 *  - ошибка/таймаут/пустой ответ upstream → фиксированная нейтральная фраза,
 *    рабочего fallback НЕТ (llmCalls=0, инструменты 0);
 *  - изоляция: Детская (та же привязка к agent:home), прочие модели и чужие
 *    агенты в маршрут не попадают;
 *  - конфиг: https или loopback http иначе boot-assert бросает (TLS).
 */

// --- агенты и инструменты ---
db.prepare(
  "insert into agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock',?,3,12000,250,1,0,0)",
).run(JSON.stringify(['builtin__smart_home', 'builtin__home', 'builtin__station_status']));
db.prepare(
  "insert into agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('kids','','mock','[]',3,12000,250,1,0,0)",
).run();
const homeId = db.prepare("select id from agents where slug='home'").get().id;
const kidsId = db.prepare("select id from agents where slug='kids'").get().id;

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
    if (u.startsWith('http://127.0.0.1:4191')) {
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
        choices: [{ index: 0, message: { role: 'assistant', content: UPSTREAM_OK }, finish_reason: 'stop' }],
      });
    }
    if (!u.startsWith('http://mock.invalid')) {
      // Любое обращение мимо upstream и LLM (Яндекс IoT, панель, HA) — потенциальная мутация/сеть.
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

test('auth: без ключа и с чужим ключом → 401, upstream не вызывался', async () => {
  resetMocks();
  const key = insertStation('route-auth', homeId, 'dry_run');
  try {
    await withApp(async (port) => {
      const r1 = await postRaw(port, null, chat('включи свет'), null);
      assert.equal(r1.status, 401);
      const r2 = await postRaw(port, null, chat('включи свет'), 'Bearer sk-station-kabinet-deadbeefdeadbeef');
      assert.equal(r2.status, 401);
      assert.equal(upstreamCalls.length, 0, 'upstream не трогали');
      assert.equal(llmCalls, 0);
    });
  } finally {
    restoreMocks();
  }
});

test('route: одна привязка kabinet+agent:home → ровно один вызов изолированного upstream', async () => {
  resetMocks();
  const key = insertStation('kabinet', homeId, 'dry_run');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('выключи свет в кабинете'));
      assert.equal(r.status, 200);
      const body = JSON.parse(r.body);
      assert.equal(body.choices[0].message.content, UPSTREAM_OK);
      assert.equal(body.model, 'agent:home');
      assert.equal(body.agent_meta.dryrun_route.outcome, 'ok');
      // upstream: фиксированный URL, тестовый ключ, модель и stream зафиксированы
      assert.equal(upstreamCalls.length, 1);
      const call = upstreamCalls[0];
      assert.equal(call.url, 'http://127.0.0.1:4191/v1/chat/completions');
      assert.equal(call.headers.Authorization, 'Bearer dryrun-test-key-not-a-secret');
      assert.equal(call.body.model, 'agent:home');
      assert.equal(call.body.stream, false);
      assert.equal(call.body.messages.at(-1).content, 'выключи свет в кабинете');
      // изоляция исполнения: никаких инструментов, LLM, Alfred и сети мимо upstream
      assert.equal(llmCalls, 0, 'раннер/LLM не вызывались');
      assert.equal(spy.station_status.length, 0);
      assert.equal(alfredPredicts, 0, 'Alfred fast path обойдён (маршрут до него)');
      assert.deepEqual(networkAttempts, [], 'сети мимо upstream и LLM не было');
      const meta = JSON.parse(lastAudit('dryrun_route.ok'));
      assert.ok(meta.ms >= 0 && meta.upstream === 'http://127.0.0.1:4191');
    });
  } finally {
    restoreMocks();
  }
});

test('route: stream-ответ для старого voice-клиента (SSE + [DONE])', async () => {
  resetMocks();
  const key = insertStation('kabinet', homeId, 'dry_run');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('выключи свет в кабинете', 'agent:home', true));
      assert.equal(r.status, 200);
      assert.match(r.headers['content-type'], /text\/event-stream/);
      const chunks = r.body.split('\n\n').filter((s) => s.startsWith('data: '));
      assert.ok(chunks.length >= 3, 'два чанка + [DONE]');
      const first = JSON.parse(chunks[0].slice(6));
      assert.equal(first.object, 'chat.completion.chunk');
      assert.equal(first.choices[0].delta.role, 'assistant');
      assert.equal(first.choices[0].delta.content, UPSTREAM_OK);
      const second = JSON.parse(chunks[1].slice(6));
      assert.equal(second.choices[0].finish_reason, 'stop');
      assert.equal(chunks.at(-1), 'data: [DONE]');
      assert.equal(llmCalls, 0);
      assert.equal(upstreamCalls.length, 1);
    });
  } finally {
    restoreMocks();
  }
});

test('route: ошибка upstream (HTTP 500) → нейтральная фраза, рабочего fallback нет', async () => {
  resetMocks();
  upstreamMode = 'http500';
  const key = insertStation('kabinet', homeId, 'dry_run');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('выключи свет в кабинете'));
      assert.equal(r.status, 200, 'клиент получает нормальный ответ, не 5xx');
      const body = JSON.parse(r.body);
      assert.equal(body.choices[0].message.content, DRYRUN_ROUTE_NEUTRAL);
      assert.equal(body.agent_meta.dryrun_route.outcome, 'error');
      assert.equal(llmCalls, 0, 'fallback в раннер/LLM запрещён');
      assert.equal(upstreamCalls.length, 1);
      const meta = JSON.parse(lastAudit('dryrun_route.error'));
      assert.match(meta.reason, /HTTP 500/);
    });
  } finally {
    restoreMocks();
  }
});

test('route: таймаут upstream → нейтральная фраза', async () => {
  resetMocks();
  upstreamMode = 'hang';
  const key = insertStation('kabinet', homeId, 'dry_run');
  const t0 = Date.now();
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('выключи свет в кабинете'));
      assert.ok(Date.now() - t0 >= 650, 'дождались таймаута ~700мс');
      assert.equal(JSON.parse(r.body).choices[0].message.content, DRYRUN_ROUTE_NEUTRAL);
      assert.equal(llmCalls, 0);
      const meta = JSON.parse(lastAudit('dryrun_route.error'));
      assert.match(meta.reason, /timeout 700ms/);
    });
  } finally {
    restoreMocks();
  }
});

test('route: пустой content upstream → нейтральная фраза', async () => {
  resetMocks();
  upstreamMode = 'empty';
  const key = insertStation('kabinet', homeId, 'dry_run');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('выключи свет в кабинете'));
      assert.equal(JSON.parse(r.body).choices[0].message.content, DRYRUN_ROUTE_NEUTRAL);
      assert.equal(llmCalls, 0);
    });
  } finally {
    restoreMocks();
  }
});

test('изоляция: Детская с той же привязкой agent:home идёт обычным путём', async () => {
  resetMocks();
  const key = insertStation('detskaya', homeId, 'off');
  llmScript = () => ({ content: 'Ответ для детской.' });
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('расскажи сказку'));
      assert.equal(JSON.parse(r.body).choices[0].message.content, 'Ответ для детской.');
      assert.equal(llmCalls, 1, 'Детская — через раннер');
      assert.equal(upstreamCalls.length, 0, 'изолированный handler не вызывался');
    });
  } finally {
    restoreMocks();
  }
});

test('изоляция: прочие модели kabinet — прозрачный прокси в LiteLLM', async () => {
  resetMocks();
  const key = insertStation('kabinet', homeId, 'dry_run');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('который час', 'op-glm-5.3-flash'));
      assert.equal(r.status, 200);
      assert.equal(llmCalls, 1);
      assert.equal(upstreamCalls.length, 0, 'маршрут только для agent:home');
    });
  } finally {
    restoreMocks();
  }
});

test('изоляция: станция с другим агентом просит agent:home → 403, upstream 0', async () => {
  resetMocks();
  const key = insertStation('route-otheragent', kidsId, 'off');
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('привет', 'agent:home'));
      assert.equal(r.status, 403);
      assert.equal(upstreamCalls.length, 0);
      assert.equal(llmCalls, 0);
    });
  } finally {
    restoreMocks();
  }
});

test('ключ берётся из файла секретов (mcp.env), если нет в env; в audit не светится', async () => {
  resetMocks();
  const key = insertStation('kabinet', homeId, 'dry_run');
  fs.writeFileSync(config.secretsFile, `DRYRUN_ROUTE_KEY=${FILE_KEY}\n`, { mode: 0o600 });
  const savedEnvKey = config.dryRunRouteKey;
  config.dryRunRouteKey = '';
  loadSecrets();
  try {
    await withApp(async (port) => {
      const r = await postRaw(port, key, chat('выключи свет в кабинете'));
      assert.equal(JSON.parse(r.body).choices[0].message.content, UPSTREAM_OK);
      assert.equal(upstreamCalls.length, 1);
      assert.equal(upstreamCalls[0].headers.Authorization, `Bearer ${FILE_KEY}`);
      const auditRow = db.prepare("select meta from audit where event in ('dryrun_route.ok') order by id desc limit 1").get();
      assert.ok(!auditRow?.meta?.includes(FILE_KEY), 'ключ не попал в audit');
    });
  } finally {
    config.dryRunRouteKey = savedEnvKey;
    fs.rmSync(config.secretsFile, { force: true });
    loadSecrets();
    restoreMocks();
  }
});

test('boot-assert: не-TLS/не-loopback upstream → бросает; loopback и https — ок', () => {
  const savedUpstream = config.dryRunRouteUpstream;
  try {
    config.dryRunRouteUpstream = 'http://192.168.88.23:4191/v1';
    assert.throws(() => assertDryRunRouteConfig(), /TLS|loopback/);
    config.dryRunRouteUpstream = 'https://alfred-local.example.invalid/v1';
    assert.doesNotThrow(() => assertDryRunRouteConfig());
    config.dryRunRouteUpstream = 'http://127.0.0.1:4191/v1';
    assert.doesNotThrow(() => assertDryRunRouteConfig());
  } finally {
    config.dryRunRouteUpstream = savedUpstream;
  }
});

test('boot-assert: не-TLS upstream с флагом выключен — сервис стартует (off по умолчанию)', () => {
  const savedUpstream = config.dryRunRouteUpstream;
  const savedEnabled = config.dryRunRoute;
  try {
    config.dryRunRoute = false;
    config.dryRunRouteUpstream = 'http://192.168.88.23:4191/v1';
    assert.doesNotThrow(() => assertDryRunRouteConfig());
  } finally {
    config.dryRunRoute = savedEnabled;
    config.dryRunRouteUpstream = savedUpstream;
  }
});
