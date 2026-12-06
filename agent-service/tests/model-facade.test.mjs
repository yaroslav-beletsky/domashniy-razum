import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// Model-facade: /internal/openclaw/v1/chat/completions — единственный путь
// инференса OpenClaw → LiteLLM. Проверяем: auth, только alias station/<slug>,
// alias мёртв без brain='openclaw', tools форвардятся в модель (Половина 2)
// и tool_calls честно возвращаются gateway'у, policy добавляется (без
// дубля), max_tokens ограничен агентом, primary→fallback.
// Конфиг — до импортов dist.
process.env.OPENCLAW_ENABLED = '1';
process.env.OPENCLAW_FACADE_TOKEN = 'facade-test-token-not-secret';
process.env.LITELLM_BASE_URL = 'http://127.0.0.1:4293/v1';

const { db } = await import('../dist/db.js');
const { facadeRouter } = await import('../dist/openclaw/model-facade.js');
const { POLICY_PROMPT } = await import('../dist/persona/safety.js');
const { config } = await import('../dist/config.js');
const { chat, chatStream } = await import('../dist/llm/litellm.js');
const { dataRouter } = await import('../dist/routes/data.js');

const FACADE_TOKEN = 'facade-test-token-not-secret';
const LLM_ANSWER = 'модель ответила';

db.prepare(
  "insert into agents(slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','primary-model','fallback-model','[]',3,12000,250,1,0,0)",
).run();
const homeId = db.prepare("select id from agents where slug='home'").get().id;
const key = `sk-station-facade-testkey12345678`;
db.prepare(
  'insert or ignore into stations(device,key_hash,brain,agent_id,created_at,updated_at) values(?,?,?,?,0,0)',
).run('facade-station', null, 'openclaw', homeId);

// --- mock LiteLLM ---
const savedFetch = globalThis.fetch;
let llm = [];
let llmMode = 'ok'; // ok | primary500 | toolcalls
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1:4293')) {
    const body = JSON.parse(opts.body ?? '{}');
    llm.push({ url: u, body, headers: opts.headers });
    if (llmMode === 'upstreamSecret') {
      return new Response('unrecognized-secret-format::fixture-only', { status: 502 });
    }
    if (llmMode === 'transportSecret') throw new Error(config.stationSceneDahuaToken);
    if (llmMode === 'primary500' && body.model === 'primary-model') {
      return new Response('boom', { status: 500 });
    }
    if (llmMode === 'toolcalls') {
      return Response.json({
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'call_abc123', type: 'function', function: { name: 'light.set', arguments: '{"light":"кухня","on":true}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      });
    }
    return Response.json({
      choices: [{ index: 0, message: { role: 'assistant', content: LLM_ANSWER }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    });
  }
  return new Response('unexpected network', { status: 500 });
};

const express = (await import('express')).default;
const app = express();
app.use(express.json());
app.use('/internal/openclaw', facadeRouter);
app.use(dataRouter);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const BASE = `http://127.0.0.1:${server.address().port}/internal/openclaw/v1/chat/completions`;

// Вызов facade — через node:http: глобальный fetch застаблен под LiteLLM,
// запросы к самому тестируемому приложению не должны попадать в стаб.
function call(body, token = FACADE_TOKEN) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          json: async () => JSON.parse(data),
          text: async () => data,
        });
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test.after(() => {
  server.close();
  globalThis.fetch = savedFetch;
});

test('facade: без токена и с чужим токеном → 401', async () => {
  assert.equal((await call({ model: 'station/home', messages: [{ role: 'user', content: 'x' }] }, null)).status, 401);
  assert.equal((await call({ model: 'station/home', messages: [{ role: 'user', content: 'x' }] }, 'wrong')).status, 401);
  assert.equal(llm.length, 0);
});

test('facade: рекурсивный agent: и произвольные модели отклоняются', async () => {
  const r1 = await call({ model: 'agent:home', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r1.status, 403);
  const r2 = await call({ model: 'openai/gpt-5', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r2.status, 403);
  const r3 = await call({ model: 'station/ghost', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r3.status, 404);
  assert.equal(llm.length, 0);
});

test('facade: alias мёртв, пока у агента нет станции с brain=openclaw', async () => {
  db.prepare("update stations set brain='legacy' where agent_id=?").run(homeId);
  const r = await call({ model: 'station/home', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r.status, 403);
  db.prepare("update stations set brain='openclaw' where agent_id=?").run(homeId);
  const r2 = await call({ model: 'station/home', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r2.status, 200);
});

test('facade: tools форвардятся в модель, имена в audit (Половина 2)', async () => {
  llm = [];
  const r = await call({
    model: 'station/home',
    messages: [{ role: 'user', content: 'x' }],
    tools: [
      { type: 'function', function: { name: 'dispatch_action', description: 'meta' } },
      { type: 'function', function: { name: 'tool_search', description: 'meta' } },
    ],
    tool_choice: 'auto',
  });
  assert.equal(r.status, 200);
  assert.equal(llm.length, 1, 'один вызов модели');
  assert.equal(llm[0].body.tools.length, 2, 'tool-схемы дошли до модели');
  assert.equal(llm[0].body.tools[1].function.name, 'tool_search');
  assert.equal(llm[0].body.tool_choice, 'auto', 'tool_choice (строка) проходит');
  const ev = db.prepare("select meta from audit where event='facade.tools' order by id desc limit 1").get();
  assert.ok(ev && ev.meta.includes('dispatch_action'), 'имена инструментов в audit');
});

test('facade: tool_calls модели возвращаются gateway (finish_reason tool_calls)', async () => {
  llm = []; llmMode = 'toolcalls';
  const r = await call({ model: 'station/home', messages: [{ role: 'user', content: 'включи свет' }] });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.choices[0].finish_reason, 'tool_calls');
  assert.equal(j.choices[0].message.tool_calls[0].id, 'call_abc123');
  assert.equal(j.choices[0].message.tool_calls[0].function.name, 'light.set');
  assert.equal(j.choices[0].message.tool_calls[0].function.arguments, '{"light":"кухня","on":true}');
  assert.equal(llm.length, 1);
  llmMode = 'ok';
});

test('facade: tool_calls в stream:true — SSE с delta.tool_calls и finish tool_calls', async () => {
  llm = []; llmMode = 'toolcalls';
  const r = await call({ model: 'station/home', stream: true, messages: [{ role: 'user', content: 'включи свет' }] });
  assert.equal(r.status, 200);
  const raw = await r.text();
  assert.ok(raw.includes('[DONE]'));
  const first = JSON.parse(raw.split('\n\n')[0].slice(6));
  assert.equal(first.choices[0].delta.tool_calls[0].function.name, 'light.set');
  assert.equal(first.choices[0].delta.tool_calls[0].index, 0);
  const last = JSON.parse(raw.split('\n\n')[1].slice(6));
  assert.equal(last.choices[0].finish_reason, 'tool_calls');
  assert.equal(llm.length, 1);
  assert.equal(llm[0].body.stream, false, 'внутри один non-streaming вызов');
  llmMode = 'ok';
});

test('facade: подставляет модель агента, инжектит policy, капит max_tokens', async () => {
  llm = []; llmMode = 'ok';
  const r = await call({
    model: 'station/home',
    messages: [{ role: 'system', content: 'персона' }, { role: 'user', content: 'включи свет' }],
    max_tokens: 4000,
    temperature: 0.7,
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.model, 'station/home');
  assert.equal(j.choices[0].message.content, LLM_ANSWER);
  assert.equal(j.usage.total_tokens, 18);
  assert.equal(llm.length, 1);
  const body = llm[0].body;
  assert.equal(body.model, 'primary-model', 'модель выбирает control plane, не OpenClaw');
  // Стартовый boosted-лимит (тихий reasoning): max(250*2,600)=600 — не 4000 от OpenClaw.
  assert.equal(body.max_tokens, 600);
  // effort=low по умолчанию: принудительное мышление GLM на agent-loop промпте
  // без него выжигает весь budget и возвращает пустой content за секунды.
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.temperature, 0);
  assert.equal(body.messages[0].role, 'system');
  assert.ok(body.messages[0].content.includes(POLICY_PROMPT.slice(0, 40)), 'policy первым system');
  assert.equal(body.messages[1].content, 'персона');
});

test('facade: policy не дублируется, если она уже приехала с персоной', async () => {
  llm = []; llmMode = 'ok';
  const r = await call({
    model: 'station/home',
    messages: [
      { role: 'system', content: `Персона. ${POLICY_PROMPT}` },
      { role: 'user', content: 'привет' },
    ],
  });
  assert.equal(r.status, 200);
  const body = llm[0].body;
  assert.equal(body.messages.length, 2, 'ничего не добавлено');
  assert.equal(body.messages[0].content, `Персона. ${POLICY_PROMPT}`);
});

test('facade: stream:true получает валидный SSE (один delta + [DONE])', async () => {
  llm = []; llmMode = 'ok';
  const r = await call({ model: 'station/home', stream: true, messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r.status, 200);
  const raw = await r.text();
  assert.match(raw, /^data: /);
  assert.ok(raw.includes('[DONE]'));
  const first = JSON.parse(raw.split('\n\n')[0].slice(6));
  assert.equal(first.choices[0].delta.content, LLM_ANSWER);
  assert.equal(first.model, 'station/home');
  // Внутри — по-прежнему один non-streaming вызов LiteLLM.
  assert.equal(llm.length, 1);
  assert.equal(llm[0].body.stream, false);
});

test('facade: сбой primary → fallback модель агента', async () => {
  llm = []; llmMode = 'primary500';
  const r = await call({ model: 'station/home', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.choices[0].message.content, LLM_ANSWER);
  assert.equal(llm.length, 2);
  assert.equal(llm[0].body.model, 'primary-model');
  assert.equal(llm[1].body.model, 'fallback-model');
  llmMode = 'ok';
});

test('LiteLLM JSON and streaming errors discard unrecognized provider secrets', async () => {
  llmMode = 'upstreamSecret';
  try {
    const opts = { model: 'primary-model', messages: [{ role: 'user', content: 'x' }] };
    for (const request of [chat, (o) => chatStream(o, () => {})]) {
      await assert.rejects(request(opts), (e) => {
        assert.equal(e.status, 502);
        assert.match(String(e), /LLM 502/);
        assert.doesNotMatch(String(e), /fixture-only/);
        assert.equal(e.body, undefined);
        return true;
      });
    }
  } finally { llmMode = 'ok'; }
});

test('facade audit redacts a Dahua credential in a transport error', async () => {
  const saved = config.stationSceneDahuaToken;
  const fixture = 'fixture-dahua-transport-secret';
  config.stationSceneDahuaToken = fixture;
  llmMode = 'transportSecret';
  try {
    const r = await call({ model: 'station/home', messages: [{ role: 'user', content: 'x' }] });
    assert.equal(r.status, 500);
    const { meta } = db.prepare("select meta from audit where event='facade.model' order by id desc limit 1").get();
    assert.match(JSON.parse(meta).error, /\[REDACTED\]/);
    assert.ok(!meta.includes(fixture));
  } finally { config.stationSceneDahuaToken = saved; llmMode = 'ok'; }
});

test('public health is available without credentials and omits the upstream address', async () => {
  const r = await savedFetch(new URL('/health', BASE));
  assert.equal(r.status, 200);
  const data = await r.json();
  assert.deepEqual(Object.keys(data).sort(), ['ok', 'service', 'uptime_s']);
  assert.equal(data.ok, true);
});
