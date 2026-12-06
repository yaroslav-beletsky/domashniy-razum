import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Live-таймауты и общий голосовой бюджет.
 *
 * Замер на живой лампе: POST к IoT занимает ~5.2 с (DONE), поэтому дефолт
 * ALFRED_LIVE_ACTION_TIMEOUT_MS поднят до 6.5 с — иначе readback не успевал
 * и любой успех выглядел как unconfirmed. Бюджет 12 с (HARD_VOICE_DEADLINE_MS)
 * и readback-бюджет 2.5 с не меняются: 6.5 POST + 2.5 readback + запас.
 *
 * Env-переменные удаляются ДО импорта config (дефолты проверяются честно),
 * поэтому статических импортов dist здесь нет.
 */

delete process.env.ALFRED_LIVE_ACTION_TIMEOUT_MS;
delete process.env.ALFRED_LIVE_READBACK_BUDGET_MS;
delete process.env.ALFRED_LIVE_LAST_TARGET_TTL_MS;

const { config } = await import('../dist/config.js');
const { HARD_VOICE_DEADLINE_MS } = await import('../dist/loop/runner.js');

test('live action timeout: дефолт 6500 мс (POST ~5.2 с на живой лампе)', () => {
  assert.equal(config.alfredLiveActionTimeoutMs, 6500);
});

test('readback-бюджет и голосовой дедлайн не изменены', () => {
  assert.equal(config.alfredLiveReadbackBudgetMs, 2500);
  assert.equal(HARD_VOICE_DEADLINE_MS, 12_000);
});

test('бюджет: 6.5 POST + 2.5 readback + запас >= 3 с укладываются в 12 с', () => {
  const reserve = HARD_VOICE_DEADLINE_MS - config.alfredLiveActionTimeoutMs - config.alfredLiveReadbackBudgetMs;
  assert.ok(reserve >= 3000, `запас после POST+readback: ${reserve} мс`);
});

test('lastTarget TTL: дефолт ~8 мин (окно владельца 5–10 минут)', () => {
  assert.equal(config.alfredLiveLastTargetTtlMs, 480_000);
});
