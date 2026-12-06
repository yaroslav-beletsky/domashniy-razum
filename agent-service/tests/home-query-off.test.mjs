import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// home.query выключен (fail-closed), пока HA не настроен: без HOME_HA_URL и
// HOME_HA_TOKEN_FILE инструмент не проектируется даже при opts.home и «*».
// bootstrap.mjs уже снял оба ключа с env; конфиг — до импортов dist.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-query-off-'));
const bindings = path.join(dir, 'bindings.json');
fs.writeFileSync(bindings, JSON.stringify([{ type: 'light', room: 'кухня', deviceId: 'dev-kitchen' }]));
process.env.ALFRED_CONFIRMED_BINDINGS_FILE = bindings;

const { db } = await import('../dist/db.js');
const { registrySnapshot } = await import('../dist/tools/registry.js');
const { homeQueryAvailable } = await import('../dist/home/query.js');
const { config } = await import('../dist/config.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('home.query: без настроенного HA не проектируется даже при opts.home и «*»', () => {
  assert.equal(config.homeHaUrl, '');
  assert.equal(config.homeHaTokenFile, '');
  assert.equal(homeQueryAvailable(), false);
  db.prepare(
    "insert or replace into agents(id,slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values(79,'hqoff','','m',null,'[\"*\"]',3,12000,250,1,0,0)",
  ).run();
  const agent = db.prepare('select * from agents where id=79').get();
  const withOpt = registrySnapshot(agent, { home: true });
  assert.deepEqual(withOpt.tools.map((t) => t.name), ['light.set', 'home.status']);
  // Версия снимка та же, что и без opt-in: для существующих агентов ничего не меняется.
  assert.equal(withOpt.version, registrySnapshot(agent).version);
});
