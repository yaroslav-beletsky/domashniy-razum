import assert from 'node:assert/strict';
import test from 'node:test';

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.textContent = ''; this.isConnected = true; this.style = {}; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  attachShadow() { return this.shadowRoot = new Element('shadow'); }
  setAttribute() {}
  set innerHTML(_) { throw new Error('HTML sink'); }
  walk() { return [this, ...this.children.flatMap(n => n.walk())]; }
}
const listeners = new Map();
const events = { addEventListener(name, fn) { listeners.set(name, fn); }, removeEventListener(name) { listeners.delete(name); } };
globalThis.HTMLElement = Element;
globalThis.document = { createElement: tag => new Element(tag), hidden: false, ...events };
globalThis.window = events;
globalThis.location = { protocol: 'http:' };
let Card;
globalThis.customElements = { get: () => Card, define: (_, value) => { Card = value; } };
await import('../custom_components/fregat_dialogue_demo/card-v1.js');

test('HTTPS, same origin, no-store, plain text, hide and deny; no polling', async (t) => {
  const original = globalThis.fetch;
  const calls = [];
  t.after(() => { globalThis.fetch = original; });
  let status = 200;
  globalThis.fetch = async (target, options) => {
    calls.push([String(target), options]);
    return { ok: status === 200, status, json: async () => ({ demo: true, station_id: 10, heard: 'ДЕМО: <img>', speech: 'ДЕМО: вымысел' }) };
  };
  const card = new Card('card');
  const config = { entry_id: 'owner', subentry_id: 'sub10', station_id: 10 };
  const hass = { user: { id: 'one', is_admin: true }, connection: {}, auth: { accessToken: 'test-only', data: { hassUrl: 'http://fixture:8123' } } };
  card.setConfig(config);
  card.hass = hass;
  card.connectedCallback();
  t.after(() => card.disconnectedCallback());
  assert.deepEqual(calls, []);
  location.protocol = 'https:';
  listeners.get('pageshow')();
  const turn = () => new Promise(resolve => setImmediate(resolve));
  await turn();
  const text = () => card.shadowRoot.walk().map(n => n.textContent);
  assert.ok(text().includes('ДЕМО · Гостинная'));
  assert.ok(text().includes('Фраза: ДЕМО: <img>'));
  assert.equal(calls[0][0], '/api/fregat_dialogue_demo/v1/owner/sub10/10');
  for (const [k,v] of Object.entries({ redirect: 'error', mode: 'same-origin', cache: 'no-store', credentials: 'omit' })) assert.equal(calls[0][1][k], v);
  card.setConfig({ ...config, station_id: 2 });
  await turn();
  assert.ok(text().includes('ДЕМО недоступно.')); // wrong-station data not displayed
  card.setConfig(config);
  await turn();
  document.hidden = true;
  listeners.get('visibilitychange')();
  assert.ok(!text().includes('Фраза: ДЕМО: <img>'));
  document.hidden = false;
  status = 403;
  listeners.get('visibilitychange')();
  await turn();
  assert.ok(text().includes('Нет доступа к ДЕМО.'));
  card.hass = { ...hass, user: { id: 'two', is_admin: false } };
  assert.deepEqual(text(), ['']);
  assert.throws(() => card.setConfig({ ...config, station_id: '10' }));
});
