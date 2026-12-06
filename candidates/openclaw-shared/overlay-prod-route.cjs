// Apply only the shared-chat delta to the compiled route in the pinned prod image.
const fs = require('node:fs');
const crypto = require('node:crypto');
const file = process.argv[2];
let src = fs.readFileSync(file, 'utf8');
if (crypto.createHash('sha256').update(src).digest('hex') !== 'eac96f83441a93bfb48d513029260ee4c0883c322582b46cf67cf9781cab5c42') {
  throw Error('unexpected production route baseline');
}
function replace(from, to) {
  if (src.split(from).length !== 2) throw Error('ambiguous overlay anchor');
  src = src.replace(from, to);
}
replace('    let brainFail;', '    let brainFail;\n    let sharedFailed = false;');
replace('        else {\n            // Мозг не ответил', `        else if (config.openClawSharedAgent) {
            brain = 'openclaw';
            sharedFailed = true;
            result = { content: SHORT_BRAINFAIL_TEXT, msTotal: oc.msTotal, rounds: 0, fallbackUsed: false, overheadMs: 0, finish: 'answer' };
        }
        else {
            // Мозг не ответил`);
replace("outcome: brain === 'legacy_fallback' ?", "outcome: sharedFailed || brain === 'legacy_fallback' ?");
replace("    const oc = await runOpenClawTurn({ agent, station: authed.station, messages, mutations: 'allow', turnStartedAt: turnT0 });", `    const mutations = config.openClawSharedAgent && authed.station.alfred_mode === 'dry_run' ? 'block' : 'allow';
    const oc = await runOpenClawTurn({ agent, station: authed.station, messages, mutations, turnStartedAt: turnT0 });`);
fs.writeFileSync(file, src);
