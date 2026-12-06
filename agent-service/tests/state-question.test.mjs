import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent } from '../dist/loop/runner.js';
import { db } from '../dist/db.js';
import { NO_CONTROL, hasMutationIntent, mutationIntent } from '../dist/loop/control.js';
const agent = { id: 1, slug: 'home', system_prompt: 'Owner style unchanged', model: 'mock', fallback_model: null,
  tools_enabled: '["builtin__smart_home"]', max_rounds: 3, budget_ms: 12000, max_tokens: 250, memory_turns: 1 };
async function withMocks(fn) {
  const savedFetch=globalThis.fetch;
  try { await fn(); } finally { globalThis.fetch=savedFetch; }
}
const run=(text,extra={})=>runAgent({agent,station:null,messages:[{role:'user',content:text}],...extra});
const lastOutcome=()=>JSON.parse(db.prepare("select meta from audit where event='agent.final' order by id desc limit 1").get().meta);
test('state questions are not mutation intent; imperatives stay commands',()=>{
  for(const text of ['свет включён?','лампа горит?','какой свет включён в детской?','выключен ли свет',
    'какое состояние света?','сколько ламп включено?','свет включен?','где выключатель?'])
    assert.equal(hasMutationIntent(text),false,text);
  for(const text of ['включи свет','выключи','не включай свет','включи, если темно','включи свет?','выключи свет?','включите свет','сделай громче?'])
    assert.equal(hasMutationIntent(text),true,text);
});
test('mutationIntent still never infers an action from state questions',()=>{
  for(const text of ['свет включён?','какой свет включён в детской?','выключен ли свет']) assert.equal(mutationIntent(text),undefined,text);
});
test('state question: model answer passes through without a tool call',()=>withMocks(async()=>{
  globalThis.fetch=async()=>Response.json({choices:[{message:{content:'Свет в детской сейчас выключен.'}}]});
  for(const text of ['свет включён?','лампа горит?','какой свет включён в детской?']){
    const r=await run(text);
    assert.equal(r.content,'Свет в детской сейчас выключен.',text);
    const final=lastOutcome();
    assert.equal(final.outcome,'answer',text);assert.equal(final.controlEvidence,false,text);
  }
}));
test('commands without a tool call are still masked with NO_CONTROL',()=>withMocks(async()=>{
  globalThis.fetch=async()=>Response.json({choices:[{message:{content:'Готово'}}]});
  for(const text of ['включи свет','включи свет?','выключи','не включай свет','включи, если темно']){
    const r=await run(text);
    assert.equal(r.content,NO_CONTROL,text);
    assert.equal(lastOutcome().outcome,'not_sent',text);
  }
}));
