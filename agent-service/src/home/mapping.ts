import { config } from '../config.js';
export interface HomeMapping { entity_id: string; active_provider: 'ha' | 'local' | 'cloud' }
/** Stable Alfred ID → explicit owner. Empty until a room is accepted; never auto-discover ownership. */
export const HOME_DEVICES: Record<string, HomeMapping> = {};
export function homeMapping(deviceId: string): HomeMapping | undefined { return HOME_DEVICES[deviceId]; }
export function haEnabled(): boolean { return config.homeProvider === 'ha'; }
