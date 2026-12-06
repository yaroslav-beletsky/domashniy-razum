import assert from 'node:assert/strict';
import test from 'node:test';

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.textContent = ''; this.isConnected = true; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  attachShadow() { return this.shadowRoot = new Element('shadow'); }
  setAttribute() {}
  set innerHTML(_) { throw new Error('HTML sink'); }
  walk() { return [this, ...this.children.flatMap(n => n.walk())]; }
}
globalThis.HTMLElement = Element;
globalThis.document = { createElement: tag => new Element(tag), addEventListener() {}, removeEventListener() {} };
globalThis.location = { protocol: 'http:', origin: 'http://fixture:8123' };
let Card;
globalThis.customElements = { get: () => Card, define: (_, value) => { Card = value; } };
await import('../ha/dialogue-pull-v1.js');

test('HTTP never requests; HTTPS uses same origin, no redirects and expires text', async (t) => {
  const original = globalThis.fetch;
  const calls = [];
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (target, options) => {
    calls.push([String(target), options]);
    return { ok: true, status: 200, json: async () => ({ snapshot: { station_id: 10, device: '192.168.88.27-5555', source: 'voice_audit',
      openclaw_final: null, ttl_ms: 60, heard: [{ ts_ms: 1, text: '<img>' }], speech: [] } }) };
  };
  const card = new Card('card');
  t.after(() => card.disconnectedCallback());
  card.setConfig({ entry_id: 'fixture', station_id: 10 });
  const hass = { user: { id: 'one', is_admin: true }, connection: {}, auth: { accessToken: 'synthetic',
    data: { hassUrl: 'http://fixture:8123' } }, fetchWithAuth() { assert.fail('unsafe destination helper'); } };
  card.hass = hass;
  card.connectedCallback();
  assert.deepEqual(calls, []);
  location.protocol = 'https:';
  location.origin = 'https://private-fixture:8443';
  card.connectedCallback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'https://private-fixture:8443/api/station_llm/dialogue/fixture/10');
  assert.equal(calls[0][1].redirect, 'error');
  assert.equal(calls[0][1].mode, 'same-origin');
  assert.equal(calls[0][1].cache, 'no-store');
  assert.ok(card.shadowRoot.walk().some(n => n.textContent === '<img>' && n.tag === 'div'));
  await new Promise(resolve => setTimeout(resolve, 85));
  assert.ok(card.shadowRoot.walk().every(n => n.textContent !== '<img>'));
  assert.throws(() => card.setConfig({ entry_id: 'fixture', station_id: 3 }));
  for (const id of [1, 2]) {
    card.setConfig({ entry_id: 'fixture', station_id: id });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(calls.at(-1)[0].endsWith(`/fixture/${id}`));
    assert.ok(card.shadowRoot.walk().every(n => n.textContent !== '<img>')); // fixture response is station 10
  }
});
