import assert from 'node:assert/strict';
import test from 'node:test';

// Small synthetic DOM: tests both the rendering API and request lifecycle.
class Node {
  constructor(tag = 'fixture') { this.tag = tag; this.children = []; this.textContent = ''; this.isConnected = true; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; }
  attachShadow() { return this.shadowRoot = new Node('shadow'); }
  addEventListener(_, cb) { this.click = cb; }
  setAttribute() {}
  descendants() { return [this, ...this.children.flatMap((n) => n.descendants())]; }
  set innerHTML(_) { throw new Error('dialogue cannot use HTML'); }
}
globalThis.HTMLElement = Node;
globalThis.document = { createElement: (tag) => new Node(tag) };
let Card;
globalThis.customElements = { get: () => Card, define: (_, ctor) => { Card = ctor; } };
await import('../out/ha/station_llm/dialogue-card-v1.js');

const config = { entry_id: 'fixture', station_id: 10, name: 'Фикстура' };
const payload = { station_id: 10, source: 'voice_audit', openclaw_final: null, heard: [],
  speech: [{ ts_ms: 1, text: '<img src=x onerror=alert(1)>' }] };
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('no startup fetch, HA auth only, separate text-only lists, clear and abort on identity change', async () => {
  const component = new Card();
  let requests = 0;
  let signal;
  let finishSecond;
  const response = { ok: true, status: 200, json: async () => payload };
  const hass = { user: { id: 'alice', is_admin: true }, connection: {}, async fetchWithAuth(path, options) {
    assert.equal(path, '/api/station_llm/dialogue/fixture/10');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    signal = options.signal;
    requests++;
    return requests === 1 ? response : new Promise((resolve) => { finishSecond = resolve; });
  } };
  component.setConfig(config);
  component.hass = hass;
  assert.equal(requests, 0);
  const elements = () => component.shadowRoot.descendants();
  const button = () => elements().find((n) => n.tag === 'button');
  button().click();
  await flush();
  assert.equal(requests, 1);
  assert.deepEqual(elements().filter((n) => n.tag === 'h3').map((n) => n.textContent),
    ['Распознанные фразы', 'Текст к озвучке', 'Финальный текст OpenClaw']);
  assert.equal(elements().filter((n) => n.textContent === 'Нет данных').length, 2);
  assert.ok(elements().some((n) => n.tag === 'div' && n.textContent === payload.speech[0].text));
  assert.ok(!elements().some((n) => n.tag === 'img'));
  button().click();
  component.hass = { ...hass, user: { id: 'bob', is_admin: false } };
  assert.ok(signal.aborted);
  finishSecond(response);
  await flush();
  assert.equal(elements().length, 1);
});

test('empty/unavailable are distinct and stale rows do not survive refresh', async () => {
  const node = new Card();
  let status = 200;
  node.setConfig(config);
  node.hass = { user: { id: 'a', is_admin: true }, connection: {},
    fetchWithAuth: async () => ({ status, ok: status === 200, json: async () => ({ ...payload, speech: [] }) }) };
  const elements = () => node.shadowRoot.descendants();
  const click = () => elements().find((n) => n.tag === 'button').click();
  click();
  await flush();
  assert.equal(elements().filter((n) => n.textContent === 'Нет данных').length, 3);
  status = 503;
  click();
  await flush();
  assert.ok(elements().some((n) => n.textContent === 'Голосовой аудит недоступен.'));
  assert.ok(!elements().some((n) => n.textContent === 'Нет данных'));
  node.disconnectedCallback();
  assert.equal(elements().length, 1);
});
