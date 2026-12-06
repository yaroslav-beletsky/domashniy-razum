import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { normalizeAlfredModes } from '../dist/db.js';
import { ALFRED_MODES } from '../dist/alfred/types.js';

/**
 * Регрессия дефекта на .207: стартовая нормализация stations.alfred_mode
 * перетирала выбранный владельцем режим. Причина — зашитый в db.ts список
 * ('off','shadow','dry_run') без 'live': каждый рестарт/пересоздание
 * контейнера сбрасывал live → off. Здесь моделируем «recreate контейнера»:
 * закрыть файл БД, открыть заново и повторить стартовую нормализацию —
 * выбранный режим обязан сохраниться. Сбрасываться в 'off' обязан только
 * мусор (NULL/пустая строка/неизвестное значение).
 */

const dir = mkdtempSync(join(tmpdir(), 'alfred-mode-persist-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function freshDb(name) {
  const file = join(dir, name);
  const db = new Database(file);
  db.exec(`CREATE TABLE stations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device TEXT UNIQUE NOT NULL,
    alfred_mode TEXT
  )`);
  return db;
}

const modes = (db) =>
  Object.fromEntries(db.prepare('SELECT device, alfred_mode FROM stations').all().map((r) => [r.device, r.alfred_mode]));

test('единый источник режимов включает live (защита от повторения дефекта)', () => {
  assert.deepEqual([...ALFRED_MODES].sort(), ['dry_run', 'live', 'off', 'shadow']);
});

test('recreate: выбранный режим каждой станции сохраняется между рестартами', () => {
  // Первый «запуск контейнера»: таблица + нормализация при старте.
  let db = freshDb('recreate.db');
  const ins = db.prepare('INSERT INTO stations (device, alfred_mode) VALUES (?,?)');
  for (const m of ALFRED_MODES) ins.run(`st-${m}`, m);
  normalizeAlfredModes(db);

  // Владелец выбрал live (PATCH /admin/stations/:id).
  db.prepare("UPDATE stations SET alfred_mode = 'live' WHERE device = 'st-off'").run();
  assert.equal(modes(db)['st-off'], 'live');

  // «Recreate контейнера»: файл БД тот же, процесс новый, миграция старта повторяется.
  db.close();
  db = new Database(join(dir, 'recreate.db'));
  normalizeAlfredModes(db);

  const after = modes(db);
  for (const m of ALFRED_MODES) {
    if (m === 'off') continue; // st-off переключён владельцем в live
    assert.equal(after[`st-${m}`], m, `режим ${m} не должен перетираться при recreate`);
  }
  assert.equal(after['st-off'], 'live', 'выбранный владельцем live пережил recreate');
  db.close();
});

test('нормализация сбрасывает только мусор, действующие режимы не трогает', () => {
  const db = freshDb('garbage.db');
  const ins = db.prepare('INSERT INTO stations (device, alfred_mode) VALUES (?,?)');
  ins.run('good-live', 'live');
  ins.run('good-shadow', 'shadow');
  ins.run('null-mode', null);
  ins.run('empty-mode', '');
  ins.run('junk-mode', 'LIVE');
  ins.run('typo-mode', 'li ve');

  const changed = normalizeAlfredModes(db);
  assert.equal(changed, 4, 'перезаписан ровно мусор, а не валидные режимы');

  const after = modes(db);
  assert.equal(after['good-live'], 'live');
  assert.equal(after['good-shadow'], 'shadow');
  assert.equal(after['null-mode'], 'off');
  assert.equal(after['empty-mode'], 'off');
  assert.equal(after['junk-mode'], 'off');
  assert.equal(after['typo-mode'], 'off');

  // Повторный прогон (ещё один рестарт) — холостой, ничего не меняет.
  assert.equal(normalizeAlfredModes(db), 0);
  db.close();
});

test('идемпотентность подряд идущих рестартов: 5 recreate подряд — режим стабилен', () => {
  const file = join(dir, 'many-recreate.db');
  let db = new Database(file);
  db.exec('CREATE TABLE stations (id INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT UNIQUE NOT NULL, alfred_mode TEXT)');
  db.prepare('INSERT INTO stations (device, alfred_mode) VALUES (?,?)').run('kitchen', 'live');
  for (let i = 0; i < 5; i++) {
    normalizeAlfredModes(db);
    db.close();
    db = new Database(file);
  }
  assert.equal(modes(db).kitchen, 'live');
  db.close();
});
