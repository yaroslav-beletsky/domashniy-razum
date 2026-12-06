import { panelRequest } from "../panel-client.js";
import { stationAddress } from "../station-network.js";
import { config } from '../config.js';
import { db, type StationRow } from '../db.js';
import { notify } from './max.js';
type State = { healthy: boolean; failures: number; alerted: boolean; applyingSince?: number };
const states = new Map<string,State>();
export function normalizeStationDevice(value: unknown): string {
  return stationAddress(value)?.panelId ?? '';
}
export async function pollStations() {
  try {
    const { status, body } = await panelRequest("GET", "/api/stations", 15000);
    if (status !== 200 || !Array.isArray(body?.stations)) return;
    const registered = db.prepare('SELECT * FROM stations').all() as StationRow[];
    for(const st of body.stations ?? []) {
      const keys = [st.device, st.id, st.serial, st.address].filter(Boolean).map(normalizeStationDevice).filter(Boolean);
      const station=registered.find(s=>keys.includes(normalizeStationDevice(s.device)));
      if (!station) continue;
      const key=normalizeStationDevice(station.device);
      const prev=states.get(key) ?? {healthy:false,failures:0,alerted:false};
      if(st.state==='healthy') {
        if(prev.alerted) notify({kind:'station.up',station,recovered:true,details:'Связь с мостом восстановлена'});
        Object.assign(prev,{healthy:true,failures:0,alerted:false,applyingSince:undefined});
      } else {
        if(st.state==='applying') {
          prev.applyingSince ??= Date.now();
          if(Date.now()-prev.applyingSince<300_000) {states.set(key,prev);continue;}
        } else prev.applyingSince=undefined;
        if(['bridge-down','offline','applying'].includes(st.state)) {
          prev.failures++;
          // Never page on startup until this process has actually observed health.
          if(prev.failures>=2 && !prev.alerted && prev.healthy) {
            notify({kind:'station.down',station,agent:st.agent?.slug,details:`Статус ${st.state}, две проверки подряд`});
            prev.alerted=true;
          }
        }
      }
      states.set(key,prev);
    }
  } catch { /* monitoring outages must not flood or affect voice */ }
}
export function startStationMonitor() {
  if(!config.stationMonitor) return;
  const tick=async()=>{await pollStations(); const t=setTimeout(()=>void tick(),60_000);t.unref();};
  const t=setTimeout(()=>void tick(),15_000); t.unref();
}
