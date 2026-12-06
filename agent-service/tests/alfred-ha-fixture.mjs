// Test Alfred's selection, conversation and routing at the HA provider boundary.
// Real guard, transport, confirmation and idempotency are tested in home-ha.
const {config} = await import('../dist/config.js');
const {HOME_DEVICES} = await import('../dist/home/mapping.js');
export function withMockHa({cfg, action, readback, ...deps}) {
  config.homeProvider = 'ha';
  for (const id of cfg.devices) HOME_DEVICES[id] = {active_provider:'ha', entity_id:`light.${id}`};
  const read = async (id) => {
    let timer;
    try {
      return await Promise.race([readback(id, cfg.readbackTimeoutMs), new Promise(resolve => {
        timer = setTimeout(() => resolve(null), cfg.readbackTimeoutMs ?? 100);
      })]);
    } catch { return null; }
    finally { clearTimeout(timer); }
  };
  return {cfg, ...deps, home: {
    readState: async entity_id => {
      const state = await read(entity_id.slice(6));
      return state?.on == null ? null : {entity_id, state: state.on ? 'on' : 'off', attributes: {}};
    },
    call: async (entity, verb, _value, operation_id) => {
      const id = entity.slice(6), on = verb === 'turn_on';
      await action(id, on ? 'on' : 'off');
      const state = await read(id);
      const [outcome, reason] = state?.offline ? ['unavailable', 'entity_unavailable']
        : state?.on === on ? ['executed', 'fresh_state_changed'] : ['unconfirmed', 'transport_after_send'];
      return {outcome, reason, operation_id, ms:0};
    },
  }};
}
