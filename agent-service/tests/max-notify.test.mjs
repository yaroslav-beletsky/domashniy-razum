import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import http from 'node:http';
const dir=mkdtempSync(join(tmpdir(),'max-notify-'));
process.env.AGENT_SECRETS_DIR=dir;
process.env.AGENT_DB_PATH=join(dir,'test.db');
process.env.LITELLM_BASE_URL='http://mock.invalid/v1';
process.env.TEST_SECRET_KEY='literal-value-hidden';
const {redactSecrets,formatAlert,MaxNotifier,signature,sendMax}=await import('../dist/notify/max.js');
const {config}=await import('../dist/config.js');
const {db,audit}=await import('../dist/db.js');
const {auditVoiceTurn}=await import('../dist/voice/turn-audit.js');
const {runAgent}=await import('../dist/loop/runner.js');
const {BUILTIN_STATION_VOLUME}=await import('../dist/mcp/builtins.js');
test('redaction, safe truncation and signatures',()=>{
 const hidden=['sk-station-midi-1234567890123456','sk-abcdefghijk','y0_abcde','AQAAAabcdef','eyJabc.def.ghi','literal-value-hidden'];
 const text=redactSecrets(hidden.join(' ')+' Bearer abcde OAuth abcde ?token=abcde&key=abcde&sig=abcde Authorization: hidden');
 for(const value of hidden) assert.ok(!text.includes(value));
 assert.ok(!text.includes('abcde'));assert.ok(!text.includes('hidden'));
 const long=formatAlert({kind:'tool.failed',details:'a'.repeat(9000)});
 assert.ok(long.length<=3800);assert.equal((long.match(/```/g)||[]).length%2,0);
 assert.match(formatAlert({kind:'tool.failed',userText:'*bold* [x]'}),/\\\*bold\\\*/);
 assert.equal(signature('timeout 123 ms'),signature('timeout 987 ms'));
});
test('dedup suppresses identical errors',async()=>{
 const texts=[]; const n=new MaxNotifier(async t=>{texts.push(t)},Date.now,()=>true);
 n.notify({kind:'tool.failed',stationKey:'test',details:'failure 123 ms'});
 n.notify({kind:'tool.failed',stationKey:'test',details:'failure 456 ms'});
 await new Promise(r=>setImmediate(r));assert.equal(texts.length,1);
});
test('station title does not repeat the room, ignoring case and whitespace',()=>{
 const text=formatAlert({kind:'tool.failed',station:{room:'Кабинет',name:'  кабинет  '}});
 assert.ok(!text.split('\n')[0].includes(' · '));
 assert.match(text,/Кабинет/);
 assert.match(formatAlert({kind:'tool.failed',station:{room:'Детская',name:'Станция Детская'}}),/Детская · Станция Детская/);
});
test('config-only secrets are redacted before audit truncation',()=>{
 const fields=['litellmApiKey','stationSceneDahuaToken','quasarIotToken','haToken','adminToken','pepper','maxBotToken','maxChatId','maxUserId'];
 const saved=fields.map(k=>config[k]);
 try {
  fields.forEach((k,i)=>config[k]=`cfg${i}xx`);
  const values=fields.map(k=>config[k]);
  const input=values.join(' ');
  for(const value of values) assert.ok(!redactSecrets(input).includes(value));
  audit('redaction.test',{traceId:values[0],error:input,padding:'x'.repeat(5000)});
  const {meta}=db.prepare("SELECT meta FROM audit WHERE event='redaction.test' ORDER BY id DESC LIMIT 1").get();
  assert.ok(meta.length<=4000);
  assert.equal(JSON.parse(meta).traceId,'[REDACTED]');
  for(const value of values) assert.ok(!meta.includes(value));
 } finally {fields.forEach((k,i)=>config[k]=saved[i]);}
});
test('voice journal and direct audit keep both texts but never persist their secrets',()=>{
 const saved=config.haToken;
 const secret='fixture-quoted"value\\private';
 config.haToken=secret;
 try {
  const heard=`Привет ${secret}`, answer=`Ответ ${secret}`;
  auditVoiceTurn({station:{id:912,device:'audit-fixture'}, heard, answer, outcome:'answered', route:'fast',ms:5});
  audit('audit.turn.fixture',{user_text:heard,reply_text:answer},912);
  const rows=db.prepare('SELECT event,meta FROM audit WHERE station_id=? ORDER BY id').all(912);
  assert.deepEqual(rows.map(row=>row.event),['voice.asr','voice.final','audit.turn.fixture']);
  const [asr, final, direct]=rows.map(({meta})=>JSON.parse(meta));
  assert.equal(asr.text,'Привет [REDACTED]');
  assert.equal(final.text,'Ответ [REDACTED]');
  assert.deepEqual(direct,{user_text:asr.text,reply_text:final.text});
 } finally {config.haToken=saved;}
});
test('MAX uses explicit user or chat recipient and redacts both',async()=>{
 const saved={maxBotToken:config.maxBotToken,maxChatId:config.maxChatId,maxUserId:config.maxUserId};
 const realFetch=globalThis.fetch;
 let calls=[];
 globalThis.fetch=async(url,options)=>{calls.push({url:new URL(url),body:JSON.parse(options.body)});return Response.json({message:{}})};
 try {
  config.maxBotToken='mock-token';config.maxChatId='chat-private';config.maxUserId='user-private';
  await sendMax('chat-private user-private');
  assert.equal(calls[0].url.searchParams.get('user_id'),'user-private');
  assert.equal(calls[0].url.searchParams.has('chat_id'),false);
  assert.equal(calls[0].body.text,'[REDACTED] [REDACTED]');
  config.maxUserId='';
  await sendMax('test');
  assert.equal(calls[1].url.searchParams.get('chat_id'),'chat-private');
  assert.equal(calls[1].url.searchParams.has('user_id'),false);
  config.maxChatId='';await sendMax('test');assert.equal(calls.length,2);
 } finally {Object.assign(config,saved);globalThis.fetch=realFetch;}
});
test('monitor normalizes both stations and never pages on cold-start offline',async()=>{
 const {normalizeStationDevice,pollStations}=await import('../dist/notify/station-monitor.js');
 for(const ip of ['48','79']) assert.equal(normalizeStationDevice(`192.168.88.${ip}:5555`),`192.168.88.${ip}-5555`);
 const realFetch=globalThis.fetch;
 const saved=config.alertsEnabled;config.alertsEnabled=true;
 let sent=0, polls=0;
 let state='offline';
 globalThis.fetch=async()=>{sent++;return Response.json({});};
 const socket=join(dir,'monitor.sock');
 const server=http.createServer((req,res)=>{
  if(req.method!=='GET'||req.url!=='/api/stations'||req.headers.authorization!=='Bearer monitor-fixture') return res.writeHead(401).end();
  polls++;
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({stations:[{id:'192.168.88.48-5555',device:'192.168.88.48:5555',state,agent:{slug:'test'}}]}));
 });
 await new Promise(resolve=>server.listen(socket,resolve));
 process.env.PANEL_SERVICE_SOCKET=socket;
 process.env.PANEL_SERVICE_SECRET='monitor-fixture';
 db.prepare('INSERT INTO stations (device,created_at,updated_at) VALUES (?,?,?)').run('192.168.88.48-5555',Date.now(),Date.now());
 try {
  await pollStations();await pollStations();assert.equal(sent,0);
  state='healthy';await pollStations();
  assert.equal(polls,3);
 }
 finally {
  delete process.env.PANEL_SERVICE_SOCKET;delete process.env.PANEL_SERVICE_SECRET;
  await new Promise(resolve=>server.close(resolve));
  globalThis.fetch=realFetch;config.alertsEnabled=saved;
 }
});
test('tool failure alerts even when model answers, clarification does not',async()=>{
 const realFetch=globalThis.fetch,realCall=BUILTIN_STATION_VOLUME.call;
 config.alertsEnabled=true;config.maxApiBase='http://max.invalid';config.maxBotToken='test-token';config.maxChatId='test-chat';
 let cards=[],llmCalls=0,clarify=false;
 globalThis.fetch=async(url,opts)=>{
  if(String(url).startsWith('http://max.invalid')){cards.push(JSON.parse(opts.body));return new Response('{}');}
  llmCalls++;
  return new Response(JSON.stringify({choices:[{message:llmCalls%2===1?{content:null,tool_calls:[{id:'c',type:'function',function:{name:'builtin__station_volume',arguments:'{}'}}]}:{content:'Не удалось изменить громкость.'}}]}));
 };
 BUILTIN_STATION_VOLUME.call=async()=>({ok:false,ms:12,text:clarify?'Какую громкость?':'service unavailable',...(clarify?{clarification:{action:'off',target:'test',candidates:[],expiresAt:Date.now()+10000}}:{})});
 const agent={id:1,slug:'test-max',system_prompt:'',model:'mock',fallback_model:null,tools_enabled:'["builtin__station_volume"]',max_rounds:4,budget_ms:10000,max_tokens:100,memory_turns:1};
 try {
  const result=await runAgent({agent,station:null,messages:[{role:'user',content:'выключи свет'}]});
  assert.equal(result.finish,'answer');await new Promise(r=>setImmediate(r));
  assert.equal(cards.length,1);assert.match(cards[0].text,/Трейс хода/);assert.match(cards[0].text,/LLM r1/);assert.match(cards[0].text,/❌/);
  clarify=true;llmCalls=0;
  await runAgent({agent,station:null,messages:[{role:'user',content:'выключи свет'}]});
  await new Promise(r=>setTimeout(r,1100));assert.equal(cards.length,1);
 } finally {globalThis.fetch=realFetch;BUILTIN_STATION_VOLUME.call=realCall;config.alertsEnabled=false;}
});
test('station events authenticated, filtered, audited and deduped',async()=>{
 const express=(await import('express')).default;
 const {dataRouter}=await import('../dist/routes/data.js');
 const {hashStationKey}=await import('../dist/auth.js');
 const key='sk-station-test-1234567890123456';
 db.prepare('INSERT INTO stations (device,key_hash,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('test-device',hashStationKey(key),'Test',Date.now(),Date.now());
  const app=express();app.use(express.json({limit:'64kb'}));app.use(dataRouter);
  app.use((err,req,res,next)=>res.status(err.status ?? 500).json({error:'invalid body'}));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 try {
  const url=`http://127.0.0.1:${server.address().port}/v1/station-events`;
  const post=()=>fetch(url,{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify({events:[{id:'a',type:'native_playback_status',error_class:'canceled'},{id:'b',type:'native_reply_failed',details:'real error'}]})});
  assert.equal((await (await post()).json()).accepted,1);
   assert.equal((await (await post()).json()).accepted,0);
   const otherKey='sk-station-other-1234567890123456';
   db.prepare('INSERT INTO stations (device,key_hash,created_at,updated_at) VALUES (?,?,?,?)').run('other-device',hashStationKey(otherKey),Date.now(),Date.now());
   const send=(events,auth=key)=>fetch(url,{method:'POST',headers:{Authorization:`Bearer ${auth}`,'Content-Type':'application/json'},body:JSON.stringify({events})});
   const before=db.prepare("SELECT COUNT(*) n FROM audit WHERE event LIKE 'bridge.%'").get().n;
   for(const [i,reason] of ['asr:SpottingRejectedError','ASR:NOSPEECHDETECTEDERROR','SpotterRejected','Canceled','Interrupted','Cancelled'].entries()) {
    for(const field of ['details','error_class']) {
     const event={id:`routine-${i}-${field}`,type:i%2?'native_exception':'native_playback_status',error_class:'other',[field]:reason};
     assert.equal((await (await send([event])).json()).accepted,0);
    }
   }
   assert.equal(db.prepare("SELECT COUNT(*) n FROM audit WHERE event LIKE 'bridge.%'").get().n,before);
   for(const marker of ['asr:SpottingRejectedError','ASR:NOSPEECHDETECTEDERROR','SpotterRejected','Canceled','Interrupted']) {
    for(const field of ['details','error_class']) {
     const event={id:`normal-${marker}-${field}`,type:'native_playback_status',error_class:'other',[field]:marker};
     assert.equal((await (await send([event])).json()).accepted,0);
     assert.equal((await (await send([{...event,id:event.id+'-exception',type:'native_exception'}])).json()).accepted,0);
    }
   }
   assert.equal((await (await send([{id:'b',type:'test',details:'other station'}],otherKey)).json()).accepted,1);
   for(let n=0;n<55;n++) await send(Array.from({length:20},(_,i)=>({id:`flood-${n}-${i}`,type:'native_playback_status',error_class:'canceled'})),otherKey);
   assert.equal((await (await post()).json()).accepted,0,'other station flood cannot evict ids');
   for(const details of [{nested:'x'.repeat(6000)},'x'.repeat(6001),'я'.repeat(3001)]) {
    assert.equal((await (await send([{id:'oversize',type:'test',details}])).json()).accepted,0);
   }
   assert.equal((await (await send([{id:'oversize',type:'test',details:'x'.repeat(6000)}])).json()).accepted,1);
   assert.equal((await send([{id:'body-limit',type:'test',details:'x'.repeat(66000)}])).status,413);
 } finally {await new Promise(r=>server.close(r));db.close();rmSync(dir,{recursive:true,force:true});}
});
