import test from 'node:test';
import assert from 'node:assert/strict';
import { AlfredLiveExecutor, LIVE_TEXT } from '../dist/alfred/live.js';

/**
 * Устойчивый readback live-режима (дефект на .207): POST 200, устройство
 * реально переключается, но хаб отвечает DEVICE_UNREACHABLE и GET ещё 2–10 с
 * показывает старое состояние — раньше это почти всегда давало «Не уверена».
 * Теперь: серия коротких попыток с backoff в общем потолке ~2.5 с, POST не
 * повторяется никогда, lastChangeAt отличает «хаб показывает старое» от
 * «устройство изменилось не в ту сторону», «принята без подтверждения» и
 * «не отвечает» — разные исходы. Pending-блокировка от дублей сохранена.
 */

const NOW = 1_700_000_000_000;

function makeExecutor(over = {}) {
  const calls = { action: [], readback: 0 };
  const audits = [];
  const state = { t: NOW };
  const ex = new AlfredLiveExecutor({
    cfg: {
      stations: ['svc-live'],
      devices: ['lamp-1'],
      actionTimeoutMs: 100,
      readbackTimeoutMs: 50,
      readbackBudgetMs: 400,
      readbackAttempts: 3,
      readbackBackoffMs: 1,
      pendingTtlMs: 10_000,
      stateTtlMs: 300_000,
      ...over.cfg,
    },
    now: over.now ?? (() => state.t),
    readback: async (id, timeoutMs) => {
      calls.readback++;
      return (over.readback ?? (async () => ({ on: null, offline: false, at: state.t, lastChangeAt: null })))(id, timeoutMs);
    },
    auditFn: (event, meta) => audits.push({ event, meta }),
  });
  return { ex, calls, audits, state };
}

test('probe: ровно одна попытка с потолком readback-бюджета, висящее чтение обрезается', async () => {
  const t0 = Date.now();
  const { ex, calls } = makeExecutor({
    cfg: { readbackTimeoutMs: 40, readbackBudgetMs: 120 },
    readback: async () => new Promise(() => {}), // висит навсегда
  });
  const st = await ex.probe('lamp-1');
  const wall = Date.now() - t0;
  assert.equal(st, null);
  assert.equal(calls.readback, 1, 'probe — одна попытка, без серии');
  assert.ok(wall < 120 + 300, `wall ${wall}мс в пределах потолка бюджета + запас на bounded`);
});

test('probe: успешное чтение кладётся в подтверждённый кэш, offline — нет', async () => {
  const { ex } = makeExecutor({
    readback: async () => ({ on: true, offline: false, at: NOW, lastChangeAt: NOW - 5_000 }),
  });
  const st = await ex.probe('lamp-1');
  assert.deepEqual(st, { on: true, at: NOW });
  assert.deepEqual(ex.get('lamp-1'), { on: true, at: NOW });

  const { ex: ex2 } = makeExecutor({
    readback: async () => ({ on: null, offline: true, at: NOW, lastChangeAt: null }),
  });
  assert.equal(await ex2.probe('lamp-1'), null);
  assert.equal(ex2.get('lamp-1'), null, 'offline не кэшируется — не выдумываем');
});

// ---------- audit: диагностика readback ----------

