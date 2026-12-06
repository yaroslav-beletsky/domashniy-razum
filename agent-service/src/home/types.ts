export type HomeOutcome = 'executed' | 'no_change' | 'unconfirmed' | 'unavailable' | 'rejected';
export interface HomeState {
  entity_id: string;
  state: string;
  last_updated: string;
  attributes?: Record<string, unknown>;
}
export interface HomeResult {
  outcome: HomeOutcome;
  reason: string;
  operation_id: string;
  ms: number;
  state?: HomeState;
  execution?: 'dry_run' | 'none';
}
export interface HomeProvider {
  capabilities(): { provider: 'ha'; entities: string[]; services: string[] };
  readState(entityId: string): Promise<HomeState | null>;
  call(entityId: string, action: string, value: unknown, opId: string, stationId: number | undefined): Promise<HomeResult>;
}
