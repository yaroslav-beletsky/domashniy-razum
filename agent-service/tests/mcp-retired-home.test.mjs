import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const dir=mkdtempSync(join(tmpdir(),'mcp-retired-home-'));
process.env.AGENT_DB_PATH=join(dir,'test.db');
const {db}=await import('../dist/db.js');
const {collectTools}=await import('../dist/mcp/registry.js');
const {callTool}=await import('../dist/mcp/pool.js');

test('retired home names cannot reach the MCP transport or Yandex IoT, even via stale caches', async t=>{
 const retired=['builtin__home','builtin__smart_home','home','smart_home','yandex_iot','zigbee'];
 const tools=[...retired.map(tool=>({tool,readOnly:true})), {tool:'write_device',readOnly:false}, {tool:'lookup',readOnly:true}]
  .map(tool=>({...tool,name:`mock__${tool.tool}`,schema:{type:'object'}}));
 const id=Number(db.prepare(`INSERT INTO mcp_servers(name,transport,url,tools_cache) VALUES ('mock','http','http://127.0.0.1:9',?)`).run(JSON.stringify(tools)).lastInsertRowid);
 const requests=[];
 t.mock.method(globalThis,'fetch',async (...args)=>{requests.push(args); throw Error('unexpected network call');});
 try {
  for(const allow of [['*'],tools.map(t=>t.name).concat(retired)]) {
   const registered=await collectTools({tools_enabled:JSON.stringify(allow)});
   assert.deepEqual(registered.filter(t=>t.function.name.startsWith('mock__')).map(t=>t.function.name),['mock__lookup']);
   assert.ok(!registered.some(t=>retired.includes(t.function.name)));
  }
  for(const tool of [...retired,'write_device']) {
   const denied=await callTool(id,tool,{action:'on',target:'fixture'},100);
   assert.equal(denied.ok,false);
   assert.equal(denied.text,'tool unavailable');
  }
  assert.equal(requests.length,0);
 } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
