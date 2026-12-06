const tag = 'station-llm-dialogue';

class StationDialogue extends HTMLElement {
  #hass;
  #context;
  #config;
  #pending;
  #button;
  #status;
  #results;

  setConfig(config) {
    if (typeof config.entry_id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(config.entry_id)
      || !Number.isInteger(config.station_id) || config.station_id < 1 || config.station_id > 2147483647) {
      throw new Error('Для «Диалога» нужны entry_id интеграции и числовой station_id.');
    }
    this.#config = { entry_id: config.entry_id, station_id: config.station_id,
      name: typeof config.name === 'string' ? config.name.slice(0, 60) : 'Станция' };
    this.#reset();
  }

  set hass(value) {
    const changed = this.#context?.connection !== value?.connection
      || this.#context?.id !== value?.user?.id || this.#context?.admin !== value?.user?.is_admin;
    this.#hass = value;
    this.#context = { connection: value?.connection, id: value?.user?.id, admin: value?.user?.is_admin };
    if (changed) this.#reset();
  }

  connectedCallback() { this.#reset(); }
  disconnectedCallback() { this.#clear(); }
  getCardSize() { return 3; }

  #clear() {
    this.#pending?.abort();
    this.#pending = undefined;
    this.shadowRoot?.replaceChildren();
  }

  #reset() {
    this.#clear();
    if (!this.isConnected || !this.#config || !this.#context?.admin) return;
    const root = this.shadowRoot ?? this.attachShadow({ mode: 'open' });
    const style = element('style', `
      .body { padding: 16px; }
      header { display: flex; align-items: start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
      h2, h3, p { margin: 0; }
      h2 { font-size: 1.25rem; line-height: 1.25; }
      h3 { font-size: 1rem; margin-bottom: 6px; }
      header p, .status, time, .note { color: var(--secondary-text-color); }
      .status { margin-top: 12px; }
      .results { display: grid; gap: 16px; }
      .results:not(:empty) { margin-top: 16px; }
      .note { margin-top: 10px; }
      ul { padding-inline-start: 1.25em; margin: 0; }
      li + li { margin-top: 8px; }
      li, section p { overflow-wrap: anywhere; max-width: 68ch; }
      time { display: block; font-size: .8125rem; }
      button { font: inherit; color: var(--primary-text-color); background: transparent;
        border: 1px solid var(--divider-color); border-radius: 8px; min-height: 44px; padding: 0 12px; cursor: pointer; }
      button:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 3px; }
      button:disabled { opacity: .65; cursor: wait; }
    `);
    const card = element('ha-card');
    const body = element('div', undefined, 'body');
    const header = element('header');
    const title = element('div');
    title.append(element('h2', 'Диалог'), element('p', this.#config.name));
    this.#button = element('button', 'Загрузить');
    this.#button.type = 'button';
    this.#button.addEventListener('click', () => void this.#load());
    header.append(title, this.#button);
    this.#status = element('p', 'Снимок голосового аудита за последние 15 минут.', 'status');
    this.#status.setAttribute('role', 'status');
    this.#results = element('div', undefined, 'results');
    body.append(header, this.#status, this.#results);
    card.append(body);
    root.append(style, card);
  }

  async #load() {
    if (!this.#context?.admin || this.#pending || !this.isConnected) return;
    const pending = new AbortController();
    this.#pending = pending;
    this.#button.disabled = true;
    this.#results.replaceChildren();
    this.#status.textContent = 'Загружаем голосовой аудит…';
    try {
      const { entry_id, station_id } = this.#config;
      const response = await this.#hass.fetchWithAuth(`/api/station_llm/dialogue/${entry_id}/${station_id}`, {
        signal: pending.signal, cache: 'no-store', redirect: 'error',
      });
      if (this.#pending !== pending) return;
      if (response.status === 401 || response.status === 403) {
        this.#status.textContent = 'Нет доступа к диалогу станции.';
        return;
      }
      if (response.status === 429) {
        this.#status.textContent = 'Чтение уже выполняется. Попробуйте позже.';
        return;
      }
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (this.#pending !== pending) return;
      if (data?.station_id !== station_id || data.source !== 'voice_audit' || data.openclaw_final !== null
        || !validRows(data.heard, 300) || !validRows(data.speech, 1000)) throw new Error();
      this.#results.append(rows('Распознанные фразы', data.heard), rows('Текст к озвучке', data.speech),
        rows('Финальный текст OpenClaw', []));
      this.#status.textContent = 'Снимок голосового аудита. Фразы и ответы показаны отдельно: в аудите нет надёжной связи между ними. Озвучка не подтверждена.';
      this.#button.textContent = 'Обновить';
    } catch {
      if (this.#pending === pending) this.#status.textContent = 'Голосовой аудит недоступен.';
    } finally {
      if (this.#pending === pending) {
        this.#pending = undefined;
        this.#button.disabled = false;
      }
    }
  }
}

function validRows(rows, limit) {
  return Array.isArray(rows) && rows.length <= 5 && rows.every((row) => row
    && Number.isSafeInteger(row.ts_ms) && row.ts_ms > 0 && row.ts_ms <= 8_640_000_000_000_000
    && typeof row.text === 'string' && row.text.length > 0 && [...row.text].length <= limit);
}

function element(tagName, text, className) {
  const node = document.createElement(tagName);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function rows(label, items) {
  const section = element('section');
  section.append(element('h3', label));
  if (!items.length) {
    section.append(element('p', 'Нет данных'));
    return section;
  }
  const list = element('ul');
  for (const { ts_ms, text } of items) {
    const li = element('li');
    const date = new Date(ts_ms);
    const time = element('time', date.toLocaleString('ru-RU'));
    time.dateTime = date.toISOString();
    li.append(time, element('div', text));
    list.append(li);
  }
  section.append(list);
  return section;
}

if (!customElements.get(tag)) customElements.define(tag, StationDialogue);
