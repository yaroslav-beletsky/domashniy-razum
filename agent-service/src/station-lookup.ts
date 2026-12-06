// Поиск станции по device. Отдельный модуль, чтобы alfred/live.ts мог
// читать снимок настроек, не зацикливая импорт с db.ts
// (db → station-config → alfred/types, а live тянется шире).
import { db, type StationRow } from "./db.js";

export function stationByDevice(device: string): StationRow | undefined {
  return db.prepare("SELECT * FROM stations WHERE device = ?").get(device) as StationRow | undefined;
}
