import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent } from '../dist/loop/runner.js';
import { db, audit, pruneAudit } from '../dist/db.js';
import { NO_CONTROL } from '../dist/loop/control.js';
import { mutationIntent } from '../dist/loop/control.js';
const agent = { id: 1, slug: 'home', system_prompt: 'Owner style unchanged', model: 'mock', fallback_model: null,
  tools_enabled: '["builtin__smart_home"]', max_rounds: 3, budget_ms: 12000, max_tokens: 250, memory_turns: 1 };
const call = (action,target='Свет') => ({ id:target, function:{name:'builtin__smart_home',arguments:JSON.stringify({action,target})} });
async function withMocks(fn) {
  const savedFetch=globalThis.fetch;
  try { await fn(); } finally { globalThis.fetch=savedFetch; }
}
const run=(text,extra={})=>runAgent({agent,station:null,messages:[{role:'user',content:text}],...extra});
test('bounded audit stays valid JSON and retention removes old data',()=>{
  audit('test.bound',{traceId:'bounded',secret:'test-only-key',details:'x'.repeat(9000)});
  const row=db.prepare("select meta from audit where event='test.bound'").get();
  assert.ok(row.meta.length<=4000);assert.equal(JSON.parse(row.meta).traceId,'bounded');assert.doesNotMatch(row.meta,/test-only-key/);
  db.prepare('insert into audit(ts,event) values(?,?)').run(Date.now()-8*86400000,'expired');
  pruneAudit();assert.equal(db.prepare("select count(*) n from audit where event='expired'").get().n,0);
});
test('negated, interrogative and alternative actions are never an inferred resolve action',()=>{
  for(const text of ['не выключи свет','включи или выключи свет','как включить свет','выключи свет?']) assert.equal(mutationIntent(text),undefined);
});
test('direct LLM success cannot claim control without evidence; trace is correlated/redacted',()=>withMocks(async()=>{
  globalThis.fetch=async()=>Response.json({choices:[{message:{content:'Готово, выключила test-only-key'}}]});
  const r=await run('выключи свет');assert.equal(r.content,NO_CONTROL);
  const final=JSON.parse(db.prepare("select meta from audit where event='agent.final' order by id desc limit 1").get().meta);
  assert.equal(final.outcome,'not_sent');assert.equal(final.controlEvidence,false);
  const rows=db.prepare('select meta from audit where json_extract(meta,\'$.traceId\')=?').all(final.traceId);
  assert.ok(rows.length>=4); assert.doesNotMatch(JSON.stringify(rows),/test-only-key/);
}));
test('legacy runner neither advertises nor executes forged smart-home calls',()=>withMocks(async()=>{
  let requests=0;
  globalThis.fetch=async(_url, opts)=>{
    const body=JSON.parse(opts.body);
    assert.ok(!body.tools?.some(t=>t.function.name==='builtin__smart_home'));
    return Response.json({choices:[{message:++requests===1 ? {tool_calls:[call('off')]} : {content:'Готово'}}]});
  };
  const r=await run('выключи свет',{agent:{...agent,tools_enabled:'["builtin__datetime","builtin__smart_home"]'}});
  assert.equal(r.content,NO_CONTROL);
  assert.ok(requests>=2);
}));
test('HTTP proxy never returns upstream secret/error bodies',async()=>{
  const express=(await import('express')).default;
  const { dataRouter }=await import('../dist/routes/data.js');
  const { hashStationKey }=await import('../dist/auth.js');
  const http=await import('node:http');
  const key='sk-station-proxy-1234567890123456';
  db.prepare('insert into stations(device,key_hash,created_at,updated_at) values(?,?,0,0)').run('proxy-test',hashStationKey(key));
  const app=express();app.use(express.json());app.use(dataRouter);
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const saved=globalThis.fetch;
  globalThis.fetch=async()=>new Response('Bearer test-only-key private upstream stack',{status:502});
  try {
    const body=await new Promise((resolve,reject)=>{
      const req=http.request(`http://127.0.0.1:${server.address().port}/v1/chat/completions`,{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'}},res=>{
        let text='';res.on('data',d=>text+=d);res.on('end',()=>resolve(text));
      });req.on('error',reject);req.end(JSON.stringify({model:'mock',messages:[]}));
    });
    assert.doesNotMatch(body,/test-only-key|private upstream|Bearer/);
    assert.match(body,/upstream_error/);
  } finally {globalThis.fetch=saved;await new Promise(r=>server.close(r));}
});
