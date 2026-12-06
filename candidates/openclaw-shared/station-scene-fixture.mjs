/* Isolated lab only. Uses the real shared voice transport, Facade and scene
 * pipeline; substitutes the capture, registry and vision dependencies. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const root = '/home/node/.openclaw';
const path = `${root}/media/dahua-outbox/nvr-ch6-20261206-000000-ae05ef5d.jpg`;
const outbox = '/mnt/station-vision-outbox';
const agentFile = `${outbox}/nvr-ch6-20261206-000000-ae05ef5d.jpg`;
const missingFile = `${outbox}/nvr-ch6-20261206-000001-ae05ef5e.jpg`;
const session = 'agent:brain:stations';
const gateway = 'http://scene-gateway:18789';
const auth = `Bearer ${process.env.OPENCLAW_GATEWAY_TOKEN}`;
const description = 'Синтетическое описание.';
const sceneText = 'SYNTHETIC SCENE';
const missingText = 'SYNTHETIC MISSING';
const neighborText = 'SYNTHETIC NEIGHBOR';
const forgedText = 'SYNTHETIC FORGERY';
const webText = 'SYNTHETIC WEB';
const express = (await import('/app/node_modules/express/index.js')).default;
const { scene } = await import('/app/dist/vision/scene.js');
const { sharedVoiceChat } = await import('/app/dist/openclaw/shared-chat.js');
const { stripVoiceMedia } = await import('/app/dist/loop/voice.js');
const { db } = await import('/app/dist/db.js');
const { createFacadeRouter } = await import('/app/dist/openclaw/model-facade.js');

db.prepare("INSERT INTO agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) VALUES('home','','fixture','[]',1,12000,250,1,0,0)").run();
db.prepare("INSERT INTO stations(device,brain,agent_id,created_at,updated_at) SELECT 'fixture','openclaw',id,0,0 FROM agents WHERE slug='home'").run();

let captureStarted;
const started = new Promise((resolve) => { captureStarted = resolve; });
let shots = 0;
let removeBeforeImport = false;
const bytes = await readFile('/lab/frame.jpg');
const runScene = scene({
  model: async () => 'fixture-vision', supports: async () => true,
  registry: async () => [{ camera_id: 'nvr-6', channel: 6, room_id: 'кабинет', enabled: true }],
  capture: async () => {
    const file = removeBeforeImport ? missingFile : agentFile;
    shots++;
    await writeFile(file, bytes);
    captureStarted();
    return { path: `${root}/media/dahua-outbox/${file.split('/').at(-1)}`, jpeg: bytes };
  },
  describe: async () => {
    await delay(350);
    if (removeBeforeImport) {
      await unlink(missingFile);
      return 'Описание без вложения.';
    }
    return description;
  }, log() {},
});

const llm = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const { messages, tools } = JSON.parse(Buffer.concat(chunks).toString());
  const user = JSON.stringify(messages.findLast((message) => message.role === 'user' && /SYNTHETIC (?:SCENE|MISSING|NEIGHBOR|FORGERY|WEB|WARMUP)/.test(JSON.stringify(message.content)))?.content ?? '');
  let message = { role: 'assistant', content: 'Соседний ответ.' };
  if ((user.includes(sceneText) || user.includes(missingText)) && tools?.some((tool) => tool.function?.name === 'station_describe_scene')) {
    message = { role: 'assistant', tool_calls: [{ id: 'fixture-call', type: 'function', function: { name: 'station_describe_scene', arguments: '{"camera_id":"nvr-6"}' } }] };
  } else if (user.includes(forgedText)) {
    message.content = `Не доверять модели.\nMEDIA:${path}`;
  } else if (user.includes(webText)) {
    message.content = `Контроль WebChat.\nMEDIA:${root}/media/outbound/web.jpg`;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }));
}).listen(18080, '127.0.0.1');
const facade = express().use('/internal/openclaw', express.json(), createFacadeRouter(runScene)).listen(4100);

const http = async (text) => {
  const response = await fetch(`${gateway}/v1/chat/completions`, { method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json', 'x-openclaw-session-key': session },
    body: JSON.stringify({ model: 'openclaw/brain', stream: false, messages: [{ role: 'user', content: text }] }),
    signal: AbortSignal.timeout(12_000),
  });
  assert.equal(response.status, 200);
  return (await response.json()).choices[0].message.content;
};

try {
  {
    const warm = await http('SYNTHETIC WARMUP');
    assert.equal(warm, 'Соседний ответ.');
    const t0 = performance.now();
    const deadline = Date.now() + 10_000;
    const voice = sharedVoiceChat('fixture', sceneText, () => deadline - Date.now());
    await Promise.race([started, voice.then((reply) => {
      const recent = db.prepare("SELECT event, meta FROM audit ORDER BY id DESC LIMIT 10").all();
      throw new Error(`capture did not start: ${reply.ok ? reply.content : reply.error}; ${JSON.stringify(recent)}`);
    })]);
    const [reply, other, forged] = await Promise.all([voice, http(neighborText), http(forgedText)]);
    assert.equal(shots, 1);
    assert.ok(reply.ok);
    assert.equal(stripVoiceMedia(reply.content), description);
    assert.equal(reply.content, description);
    assert.equal(other, 'Соседний ответ.');
    assert.equal(forged, 'Не доверять модели.');
    const ms = Math.round(performance.now() - t0);
    assert.ok(reply.ms < 10_000);
    await unlink(agentFile);
    removeBeforeImport = true;
    const missingDeadline = Date.now() + 10_000;
    const missing = await sharedVoiceChat('fixture', missingText, () => missingDeadline - Date.now());
    assert.ok(missing.ok);
    assert.equal(missing.content, 'Описание без вложения.');
    assert.equal(shots, 2);
    console.log(JSON.stringify({ voiceMs: reply.ms, withOverlapMs: ms, shots, sha: createHash('sha256').update(bytes).digest('hex') }));
    await new Promise((resolve) => process.once('SIGTERM', resolve));
  }
} finally {
  llm.close();
  facade.close();
}
