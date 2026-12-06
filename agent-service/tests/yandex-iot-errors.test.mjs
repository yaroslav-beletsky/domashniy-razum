import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AGENT_DB_PATH = join(mkdtempSync(join(tmpdir(), 'iot-errors-')), 'test.db');
process.env.KEY_PEPPER='mock-pepper';
process.env.QUASAR_IOT_TOKEN='mock-iot';
const {yandexDeviceAction,yandexGroupAction,yandexHousehold}=await import('../dist/mcp/yandex-iot.js');

test('device/group failures retain provider code, message, offline state; no false success (mock only)',async()=>{
 const realFetch=globalThis.fetch;
 let result={status:'ERROR',error_code:'DEVICE_UNREACHABLE',error_message:'Zigbee delivery timed out'};
 let malformed=false;
 const device={id:'lamp',name:'Свет',room:'bedroom',type:'devices.types.light',state:'offline',capabilities:[{type:'devices.capabilities.on_off',state:{instance:'on',value:true}}]};
 globalThis.fetch=async(url,init={})=>{
  assert.ok(String(url).startsWith('https://api.iot.yandex.net/'));
  if(!init.method) return Response.json({rooms:[{id:'bedroom',name:'Спальня'}],devices:[device],groups:[]});
  const key=String(url).includes('/groups/')?'groups':'devices';
  return Response.json(malformed?{}:{[key]:[{id:'lamp',capabilities:[{state:{action_result:{status:'DONE'}}},{state:{action_result:result}}]}]});
 };
 try {
  assert.equal((await yandexHousehold(2000)).devices[0].state,'offline');
  for(const [code,message] of Object.entries({DEVICE_UNREACHABLE:'устройство недоступно',DEVICE_OFFLINE:'устройство не в сети',DEVICE_BUSY:'устройство занято',INVALID_ACTION:'действие не поддерживается',INVALID_VALUE:'действие не поддерживается',INTERNAL_ERROR:'сбой или таймаут',TIMEOUT:'сбой или таймаут',NEW_ERROR:'Яндекс вернул статус ERROR'})) {
   result={status:'ERROR',error_code:code,error_message:'provider detail'};
   for(const call of [yandexDeviceAction,yandexGroupAction]) {
    const text=await call(device,'off',null,2000);
    assert.ok(text.includes(`[${code}]`));assert.ok(text.includes(message));assert.match(text,/provider detail/);
   }
  }
  result={status:'DONE'};
  assert.equal(await yandexDeviceAction(device,'off',null,2000),'выполнено');
  malformed=true;
  assert.notEqual(await yandexDeviceAction(device,'off',null,2000),'выполнено');
 } finally {await (await import('../dist/background.js')).drainBackground();globalThis.fetch=realFetch;}
});
