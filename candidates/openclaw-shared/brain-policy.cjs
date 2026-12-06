// Applied to a parsed copy of the running host config; fail closed on drift.
module.exports = function brainPolicy(c) {
  const main = c.agents?.entries?.main;
  if (!main?.tools?.deny?.includes('bundle-mcp') || c.agents.entries.brain ||
      c.tools?.profile !== 'minimal' || !c.tools?.deny?.includes('gateway') ||
      c.plugins?.enabled !== false || c.plugins?.slots?.memory !== 'none' ||
      c.hooks?.enabled !== false || c.cron?.enabled !== false ||
      c.tools.toolSearch !== undefined || c.tools.codeMode !== undefined ||
      c.agents?.ownership !== 'explicit' || Object.keys(c.session ?? {}).length ||
      !Array.isArray(c.agents?.defaults?.skills) || c.agents.defaults.skills.length ||
      Object.keys(c.channels ?? {}).length || (c.bindings ?? []).length) {
    throw new Error('incompatible main policy or background/ingress configuration');
  }
  c.agents.entries.brain = {
    workspace: '/home/node/.openclaw/workspace-brain',
    skills: [],
    tools: { deny: ['*'] },
  };
  // The provider may otherwise get generated discovery helpers even with deny: '*'.
  c.tools.toolSearch = false;
  c.tools.codeMode = false;
  c.session = { reset: { mode: 'none' } };
  return c;
};
