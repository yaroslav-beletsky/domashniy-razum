(() => {
  'use strict';
  const rooms = new Map([...document.querySelectorAll('[data-station]')].map((room) => [
    Number(room.dataset.station), {
      status: room.querySelector('.status'), content: room.querySelector('.content'),
      heard: room.querySelector('.heard'), speech: room.querySelector('.speech'), timer: null,
    },
  ]));
  let active = null;
  let next = null;
  const label = (room, text) => { if (room.status.textContent !== text) room.status.textContent = text; };
  function clear(room, text = 'Источник не подключён') {
    clearTimeout(room.timer);
    room.content.hidden = true;
    room.heard.replaceChildren();
    room.speech.replaceChildren();
    label(room, text);
  }
  function valid(rows, cap) {
    return Array.isArray(rows) && rows.length <= 5 && rows.every((r) => r &&
      Number.isSafeInteger(r.ts_ms) && typeof r.text === 'string' && [...r.text].length <= cap);
  }
  function draw(node, rows) {
    const items = (rows.length ? rows.map((row) => row.text) : ['Нет записей']).map((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    });
    node.replaceChildren(...items);
  }
  async function poll() {
    if (document.hidden || active || location.protocol !== 'https:') return;
    const controller = new AbortController();
    active = controller;
    const started = performance.now();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetch('./snapshot', {
        mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal,
      });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) throw Error();
      const snapshots = await response.json();
      if (active !== controller || document.hidden) return;
      if (!Array.isArray(snapshots) || snapshots.length !== rooms.size ||
          new Set(snapshots.map((s) => s?.station_id)).size !== rooms.size ||
          snapshots.some((s) => !rooms.has(s?.station_id))) throw Error();
      for (const data of snapshots) {
        const room = rooms.get(data.station_id);
        const remaining = data.ttl_ms - (performance.now() - started);
        if (!Number.isSafeInteger(data.ttl_ms) || remaining <= 0 || data.ttl_ms > 25000 ||
            !valid(data.heard, 300) || !valid(data.speech, 1000)) { clear(room); continue; }
        if (!data.heard.length && !data.speech.length) {
          clear(room, 'Нет свежих реплик');
          room.timer = setTimeout(() => clear(room), remaining);
          continue;
        }
        clearTimeout(room.timer);
        draw(room.heard, data.heard);
        draw(room.speech, data.speech);
        room.content.hidden = false;
        label(room, 'Последний снимок');
        room.timer = setTimeout(() => clear(room), remaining);
      }
    } catch {
      if (active === controller) for (const room of rooms.values()) clear(room, 'Панель недоступна');
    } finally {
      clearTimeout(timeout);
      if (active === controller) {
        active = null;
        if (!document.hidden) next = setTimeout(poll, 5000);
      }
    }
  }
  function reset() {
    clearTimeout(next);
    active?.abort();
    active = null;
    for (const room of rooms.values()) clear(room);
  }
  document.addEventListener('visibilitychange', () => { reset(); if (!document.hidden) poll(); });
  window.addEventListener('pagehide', reset);
  window.addEventListener('pageshow', (event) => { if (event.persisted) { reset(); poll(); } });
  if (location.protocol !== 'https:') for (const room of rooms.values()) clear(room, 'Откройте Home Assistant по HTTPS');
  else poll();

  const setup = document.querySelector?.('#provision');
  if (!setup || location.origin !== 'https://ha.home.ru') return;
  const field = (name) => setup.querySelector(`[data-${name}]`);
  const controls = [...setup.querySelectorAll('button[data-action]')];
  let busy = false;
  setup.hidden = false;
  const messages = {
    initial: 'Сначала создайте несекретную канарейку.',
    canary: 'Создайте и проверьте бэкап, затем восстановите только этот App.',
    restored: 'Контроль найден, файла ключа нет. Подтвердите проверку по инструкции.',
    key: 'Ключ создан. Живое чтение выключено.',
    live: 'Чтение включено до остановки App. Для отключения нажмите Stop в HA.',
    blocked: 'Файлы provisioning не прошли проверку. Не продолжайте.',
  };
  function render(v) {
    field('result').textContent = messages[v.state] + (v.ca ? '' : ' Публичный CA не прошёл проверку или не задан.') +
      (v.tls ? ' TLS проверен для этой сессии.' : '');
    field('key').value = v.public_hex || '';
    field('fingerprint').value = v.public_sha256 || '';
    field('public').hidden = !v.public_hex;
    field('marker').value = v.backup_control || '';
    field('control').hidden = !v.backup_control;
    const available = {refresh: true, canary: v.ca && v.state === 'initial',
      'confirm-backup': v.state === 'restored' && !v.gate,
      tls: v.ca && (v.state === 'key' || v.state === 'restored' && v.gate),
      generate: v.state === 'restored' && v.gate && v.tls,
      'enable-live': v.state === 'key' && v.tls};
    for (const b of controls) b.hidden = !available[b.dataset.action];
  }
  async function request(action, token) {
    const response = await fetch(action ? `./provision/${action}` : './provision', {
      method: action ? 'POST' : 'GET', headers: action ? {'X-Dialogue-CSRF': token} : {},
      mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      // With the document's no-referrer policy, browsers can send Origin: null on POST.
      referrerPolicy: action ? 'origin' : 'no-referrer',
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) throw Error();
    return response.json();
  }
  async function operate(action) {
    if (busy) return;
    if (action === 'confirm-backup' && !window.confirm('Проверены все действующие профили бэкапа и точечный restore?')) return;
    if (action === 'enable-live' && !window.confirm('Включить запросы, которые могут прочитать живой аудит?')) return;
    busy = true;
    controls.forEach((b) => { b.disabled = true; });
    try {
      const current = await request();
      render(action && action !== 'refresh' ? await request(action, current.csrf) : current);
    } catch {
      for (const b of controls) b.hidden = b.dataset.action !== 'refresh';
      field('result').textContent = 'Не удалось подтвердить результат. Обновите статус; не повторяйте действие вслепую.';
    } finally {
      busy = false;
      controls.forEach((b) => { b.disabled = false; });
    }
  }
  for (const b of controls) b.addEventListener('click', () => operate(b.dataset.action));
  setup.addEventListener('toggle', () => { if (setup.open) operate('refresh'); });
})();
