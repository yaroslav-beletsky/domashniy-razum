import test from "node:test";
import assert from "node:assert/strict";

const { db } = await import("../dist/db.js");
const { auditVoiceTurn, clipVoice, normalizeVoiceOutcome } = await import("../dist/voice/turn-audit.js");

const station = { id: 79, device: "192.168.88.79:1961" };

function last(event) {
  const r = db.prepare("select meta from audit where event=? order by id desc limit 1").get(event);
  return r ? JSON.parse(r.meta) : null;
}

test("clipVoice режет длину и схлопывает пробелы", () => {
  assert.equal(clipVoice("  привет   дом  ", 300), "привет дом");
  assert.equal(clipVoice("а".repeat(500), 300).length, 300);
});

test("неизвестный исход не становится успехом", () => {
  assert.equal(normalizeVoiceOutcome("executed"), "executed");
  assert.equal(normalizeVoiceOutcome("planned"), "no_op");
  assert.equal(normalizeVoiceOutcome("dry_run_blocked"), "no_op");
  assert.equal(normalizeVoiceOutcome(undefined), "no_op");
});

test("voice.asr и voice.final пишут реплику и ответ, без промпта", () => {
  auditVoiceTurn({
    station, agentId: 3,
    heard: "включи мох",
    answer: "Включила мох.",
    outcome: "executed",
    route: "alfred",
    lane: "home",
    tools: ["light.set"],
    model: "glm-4.6",
    ms: 812,
    asrMs: 640,
    confidence: 0.91,
  });
  const asr = last("voice.asr");
  assert.equal(asr.text, "включи мох");
  assert.equal(asr.station, station.device);
  assert.equal(asr.ms, 640);
  assert.equal(asr.confidence, 0.91);
  assert.equal("prompt" in asr, false);

  const fin = last("voice.final");
  assert.equal(fin.text, "Включила мох.");
  assert.equal(fin.outcome, "executed");
  assert.equal(fin.route, "alfred");
  assert.equal(fin.lane, "home");
  assert.deepEqual(fin.tools, ["light.set"]);
  assert.equal(fin.model, "glm-4.6");
  assert.equal(fin.ms, 812);
  assert.equal(fin.fallback, undefined);
});

test("fallback помечается, длинный ответ обрезается до 1000", () => {
  auditVoiceTurn({
    station,
    heard: "б".repeat(600),
    answer: "в".repeat(1500),
    outcome: "unavailable",
    route: "legacy_fallback",
    fallback: true,
    ms: 12000,
  });
  assert.equal(last("voice.asr").text.length, 300);
  const fin = last("voice.final");
  assert.equal(fin.text.length, 1000);
  assert.equal(fin.outcome, "unavailable");
  assert.equal(fin.fallback, true);
});

test("секрет в реплике маскируется", () => {
  auditVoiceTurn({
    station,
    heard: "мой ключ sk-abcdefghijklmnopqrstuvwxyz",
    answer: "не повторяю",
    outcome: "rejected",
    route: "guard",
    ms: 20,
  });
  const asr = last("voice.asr");
  assert.equal(asr.text.includes("abcdefghijklmnopqrstuvwxyz"), false);
  assert.match(asr.text, /sk-\*\*\*/);
});
