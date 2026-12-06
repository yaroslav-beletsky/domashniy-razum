import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { normalizeBrainModes } from '../dist/db.js';
import { BRAIN_MODES } from '../dist/brain/modes.js';

/**
 * Тот же класс регрессии, что alfred-mode-persistence: стартовая нормализация
 * stations.brain обязана сбрасывать в 'legacy' только мусор (NULL/пусто/
 * неизвестное) и НИКОГДА — действующий 'openclaw', выбранный владельцем
 * (PATCH /admin/stations/:id или SQL). Иначе каждый рестарт/пересоздание
 * контейнера тихо возвращал бы колонку на legacy-путь.
 */

const dir = mkdtempSync(join(tmpdir(), 'brain-mode-persist-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function freshDb(name) {
  const db = new Database(join(dir, name));
  db.exec(`CREATE TABLE stations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device TEXT UNIQUE NOT NULL,
    brain TEXT
  )`);
  return db;
}

const modes = (db) =>
  Object.fromEntries(db.prepare('SELECT device, brain FROM stations').all().map((r) => [r.device, r.brain]));

test('brain: список режимов — legacy|openclaw, default не в списке значений', () => {
  assert.deepEqual([...BRAIN_MODES], ['legacy', 'openclaw']);
});

test('recreate: brain=openclaw переживает рестарты и перерождение контейнера', () => {
  let db = freshDb('recreate.db');
  const ins = db.prepare('INSERT INTO stations (device, brain) VALUES (?,?)');
  for (const m of BRAIN_MODES) ins.run(`st-${m}`, m);
  normalizeBrainModes(db);

  // Владелец включил пилот на «Детской» (PATCH/SQL).
  db.prepare("UPDATE stations SET brain = 'openclaw' WHERE device = 'st-legacy'").run();
  assert.equal(modes(db)['st-legacy'], 'openclaw');

  // «Recreate контейнера»: тот же файл БД, новый процесс, нормализация повторяется.
  db.close();
  db = new Database(join(dir, 'recreate.db'));
  normalizeBrainModes(db);

  const after = modes(db);
  assert.equal(after['st-legacy'], 'openclaw', 'выбранный владельцем openclaw пережил recreate');
  assert.equal(after['st-openclaw'], 'openclaw');
  db.close();
});

test('нормализация brain сбрасывает только мусор, действующие режимы не трогает', () => {
  const db = freshDb('garbage.db');
  const ins = db.prepare('INSERT INTO stations (device, brain) VALUES (?,?)');
  ins.run('good-legacy', 'legacy');
  ins.run('good-openclaw', 'openclaw');
  ins.run('junk-null', null);
  ins.run('junk-empty', '');
  ins.run('junk-unknown', 'gpt-brain');
  const changed = normalizeBrainModes(db);
  assert.equal(changed, 3, 'сброшены ровно мусорные значения');
  const after = modes(db);
  assert.equal(after['good-legacy'], 'legacy');
  assert.equal(after['good-openclaw'], 'openclaw');
  assert.equal(after['junk-null'], 'legacy');
  assert.equal(after['junk-empty'], 'legacy');
  assert.equal(after['junk-unknown'], 'legacy');
  db.close();
});
