/* Isolated lab only. Real shared voice transport, Facade and the direct
 * scene-intent path over a poisoned shared session. Capture, registry,
 * brain and vision upstreams are synthetic. The legacy tool path stays
 * covered by station-scene-fixture.mjs and is not re-tested here.
 *
 * Contract under test (implemented after this lab lands):
 *  - scene.js: sceneDirect(deps) => (binding, deadline, signal),
 *    binding = { question, selector? }; missing selector => ASK_ROOM
 *    without any capture.
 *  - describe.js: describe(alias, jpeg, question, signal) — the current
 *    question travels with the JPEG.
 *  - model-facade.js: createFacadeRouter(sceneRunner, directRunner).
 *  - shared-chat/voice-lease: intent from the current utterance only;
 *    explicit room question => capture; explicit question without a room
 *    and without a binding => ASK_ROOM + the question is remembered; a
 *    room-only answer consumes the remembered question; a pronoun
 *    follow-up uses the last scene of this station (TTL 5 min) or falls
 *    through to the plain brain when there is no binding.
 *  - scene.js refusal phrases (Designer): CAMERA_UNAVAILABLE =
 *    «Камера не ответила. Спроси ещё раз.», SCENE_UNAVAILABLE =
 *    «Не могу описать. Спроси ещё раз.», NO_CAMERA (room named, no camera
 *    in the registry) = «Там нет камеры. Назови другую комнату.» without
 *    capture and without falling through to the brain. "No camera" means:
 *    the registry has no enabled camera for the room, OR the room is known
 *    only from the canonical persona list (room_aliases, synonyms
 *    normalized) — the registry wins over the list. A word that is a room
 *    in neither goes to the plain brain. UNCLEAR (honest
 *    frame, empty/useless description) = «Не разобрать. Спроси ещё раз.»
 *    with the attachment kept in the «Колонки» history. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';

const root = '/home/node/.openclaw';
const outbox = '/mnt/station-vision-outbox';
const session = 'agent:brain:stations';
const gateway = 'http://scene-gateway:18789';
const auth = `Bearer ${process.env.OPENCLAW_GATEWAY_TOKEN}`;

const express = (await import('/app/node_modules/express/index.js')).default;
const { sceneDirect, ASK_ROOM, CAMERA_UNAVAILABLE, SCENE_UNAVAILABLE, NO_CAMERA, UNCLEAR } = await import('/app/dist/vision/scene.js');
const { sharedVoiceChat } = await import('/app/dist/openclaw/shared-chat.js');
const { stripVoiceMedia } = await import('/app/dist/loop/voice.js');
const { db } = await import('/app/dist/db.js');
const { createFacadeRouter } = await import('/app/dist/openclaw/model-facade.js');
const { visionClient } = await import('/app/dist/vision/describe.js');

db.prepare("INSERT INTO agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) VALUES('home','','fixture','[]',1,12000,250,1,0,0)").run();
for (const device of ['fixture', 'fixture2']) {
  db.prepare("INSERT INTO stations(device,brain,agent_id,created_at,updated_at) SELECT ?, 'openclaw', id, 0, 0 FROM agents WHERE slug='home'").run(device);
}

const frames = await Promise.all([1, 2, 3, 4].map((k) => readFile(`/lab/frames/f${k}.jpg`)));
const state = { shots: 0, poison: null, failCapture: false, failSupports: false, failDescribe: false, useless: false, questions: [], turns: [], stages: [] };
const alias = 'fixture-vision';

// One stub plays both upstreams of the Facade: the brain (plain chat) and
// the vision model (chat with an image part). They share the URL, so the
// discriminator is the image part in the last user message.
const stub = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  res.setHeader('content-type', 'application/json');
  if (req.url === '/model/info') {
    // Форма настоящего LiteLLM: visionClient проверяет model_name и
    // model_info.{supports_vision,mode}, а не id.
    res.end(JSON.stringify({ data: state.failSupports ? [] : [{ model_name: alias, model_info: { supports_vision: true, mode: 'chat' } }] }));
    return;
  }
  if (req.url === '/chat/completions' || req.url === '/v1/chat/completions') {
    const messages = body.messages ?? [];
    // Vision-вызовы describe идут мимо Gateway (без runtime-context): маркер —
    // image_url в user-сообщении. Мозг идёт через Gateway, который добавляет
    // последним user-сообщением служебный блок «OpenClaw runtime context:» —
    // реплика пользователя всегда перед ним.
    const visionMsg = messages.findLast((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));
    if (visionMsg) {
      const parts = visionMsg.content;
      state.questions.push(parts.find((p) => p.type === 'text')?.text ?? null);
      if (state.failDescribe) { res.statusCode = 500; res.end('{}'); return; }
      const content = state.useless ? 'Ничего не видно, слишком темно.' : `Синтетическое описание кадра ${state.shots}.`;
      res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop',
        message: { role: 'assistant', content } }] }));
      return;
    }
    const last = messages.findLast((m) => m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith('OpenClaw runtime context:'));
    // Gateway оборачивает реплику: «[дата] текст\n\nRuntime: agent=...» —
    // снимаем обёртку, эхо отвечает на чистый текст пользователя.
    const user = String(last?.content ?? '').replace(/^\[[^\]]*\]\s*/, '').replace(/\n\nRuntime: [\s\S]*$/, '');
    const content = state.poison === 'refuse' ? 'Камера сейчас недоступна, попробуйте позже.'
      : state.poison === 'tree' ? 'В кабинете стоит ёлка, комната пуста.'
      : `Эхо: ${user}`;
    res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] }));
    return;
  }
  res.statusCode = 404;
  res.end('{}');
}).listen(18080, '127.0.0.1');

const v = visionClient(process.env.LITELLM_BASE_URL, process.env.LITELLM_API_KEY);
const direct = sceneDirect({
  model: async () => alias,
  supports: v.supports,
  registry: async () => [
    { camera_id: 'nvr-2', recorder_id: 'nvr', channel: 2, room_id: 'кухня', enabled: true },
    { camera_id: 'nvr-5', recorder_id: 'nvr', channel: 5, room_id: 'гараж', enabled: false },
    { camera_id: 'nvr-6', recorder_id: 'nvr', channel: 6, room_id: 'кабинет', enabled: true },
  ],
  capture: async (channel) => {
    if (state.failCapture) throw new Error('fixture camera down');
    const t0 = performance.now();
    state.shots++;
    const jpeg = frames[(state.shots - 1) % frames.length];
    const name = `nvr-ch${channel}-20261206-${String(1000000 + state.shots).slice(1)}-ae05ef${(0x50 + state.shots).toString(16)}.jpg`;
    await writeFile(`${outbox}/${name}`, jpeg);
    state.stages.push({ stage: 'capture', shot: state.shots, ms: Math.round(performance.now() - t0) });
    return { path: `${root}/media/dahua-outbox/${name}`, jpeg };
  },
  describe: async (alias, jpeg, question, signal) => {
    const t0 = performance.now();
    try { return await v.describe(alias, jpeg, question, signal); }
    finally { state.stages.push({ stage: 'describe', shot: state.shots, ms: Math.round(performance.now() - t0) }); }
  },
  log() {},
});
const toolUnused = async () => { throw new Error('tool path is covered by station-scene-lab.sh'); };
const facade = express().use('/internal/openclaw', express.json(), createFacadeRouter(toolUnused, direct)).listen(4100);

const http = async (text) => {
  const response = await fetch(`${gateway}/v1/chat/completions`, { method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json', 'x-openclaw-session-key': session },
    body: JSON.stringify({ model: 'openclaw/brain', stream: false, messages: [{ role: 'user', content: text }] }),
    signal: AbortSignal.timeout(12_000),
  });
  assert.equal(response.status, 200);
  return (await response.json()).choices[0].message.content;
};
const voice = async (device, text) => {
  const deadline = Date.now() + 10_000;
  const t0 = performance.now();
  const reply = await sharedVoiceChat(device, text, () => deadline - Date.now());
  assert.ok(reply.ok, `${text}: ${reply.ok ? '' : reply.error}`);
  const totalMs = Math.round(performance.now() - t0);
  assert.ok(totalMs < 10_000);
  assert.equal(stripVoiceMedia(reply.content), reply.content);
  state.turns.push({ device, text, ms: totalMs, shots: state.shots });
  return reply;
};

try {
  // Ordinary turns without scene intent never capture.
  assert.equal(await http('Привет!'), 'Эхо: Привет!');
  assert.equal((await voice('fixture', 'Расскажи анекдот.')).content, 'Эхо: Расскажи анекдот.');
  assert.equal(state.shots, 0);

  // Poison the shared session through the lease-less path: camera questions
  // answered directly, no tool call — the pattern that broke the brain.
  state.poison = 'refuse';
  assert.equal(await http('Что там происходит в кабинете?'), 'Камера сейчас недоступна, попробуйте позже.');
  state.poison = 'tree';
  assert.equal(await http('Что там происходит в кабинете?'), 'В кабинете стоит ёлка, комната пуста.');
  state.poison = null;
  assert.equal(state.shots, 0);

  // Clarification flow on a station without any binding.
  assert.equal((await voice('fixture2', 'А что он держит?')).content, 'Эхо: А что он держит?');
  assert.equal(state.shots, 0);
  assert.equal((await voice('fixture2', 'Что происходит?')).content, ASK_ROOM);
  assert.equal(state.shots, 0);
  assert.equal((await voice('fixture2', 'в кабинете')).content, 'Синтетическое описание кадра 1.');
  assert.equal(state.shots, 1);

  // Room named, but the registry has no camera on it: phrase 6, no capture,
  // never falls through to the brain. Same for a canonical persona room
  // missing from the registry; a non-room word goes to the plain brain.
  assert.equal((await voice('fixture2', 'Что происходит в гараже?')).content, NO_CAMERA);
  assert.equal((await voice('fixture2', 'Что происходит в коридоре?')).content, NO_CAMERA);
  assert.equal((await voice('fixture2', 'Что происходит в Украине?')).content, 'Эхо: Что происходит в Украине?');
  assert.equal(state.shots, 1);

  // Poisoned history must not leak into the direct path: fresh frame every
  // turn, the follow-up re-captures with its own question.
  const first = await voice('fixture', 'Что там происходит в кабинете?');
  assert.equal(first.content, 'Синтетическое описание кадра 2.');
  assert.equal((await voice('fixture', 'А что он держит?')).content, 'Синтетическое описание кадра 3.');
  assert.equal((await voice('fixture', 'Что там происходит в кабинете?')).content, 'Синтетическое описание кадра 4.');
  assert.equal(state.shots, 4);

  // Honest frame, useless description (darkness): phrase 7, the attachment
  // stays in the history, the voice hears only the phrase.
  state.useless = true;
  assert.equal((await voice('fixture', 'Что там происходит в кабинете?')).content, UNCLEAR);
  state.useless = false;
  assert.equal(state.shots, 5);

  // Honest refusals: no stale description, no receipt, no false attachment.
  state.failCapture = true;
  assert.equal((await voice('fixture', 'Что там происходит в кабинете?')).content, CAMERA_UNAVAILABLE);
  state.failCapture = false;
  state.failSupports = true;
  assert.equal((await voice('fixture', 'Что там происходит в кабинете?')).content, SCENE_UNAVAILABLE);
  state.failSupports = false;
  state.failDescribe = true;
  assert.equal((await voice('fixture', 'Что там происходит в кабинете?')).content, SCENE_UNAVAILABLE);
  state.failDescribe = false;

  // The current question travels with the JPEG on every describe call.
  assert.deepEqual(state.questions, [
    'Что происходит?',
    'Что там происходит в кабинете?',
    'А что он держит?',
    'Что там происходит в кабинете?',
    'Что там происходит в кабинете?',
    'Что там происходит в кабинете?',
  ]);
  console.log(JSON.stringify({ voiceMs: first.ms, shots: state.shots, turns: state.turns, stages: state.stages }));
  await new Promise((resolve) => process.once('SIGTERM', resolve));
} finally {
  stub.close();
  facade.close();
}
