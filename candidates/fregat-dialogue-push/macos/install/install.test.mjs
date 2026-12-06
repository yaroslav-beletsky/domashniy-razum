import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { operate } from './keys.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bash = (script, args = [], cwd = here) => execFileSync('/bin/bash', ['-c', script, 'test', ...args], { cwd });
const load = 'source "$1/installer.sh"; shift; ';
const uid = process.getuid(), gid = process.getgid();
const names = ['mac-ed25519.pem', 'projection-ed25519.pem'];
const fixture = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dialogue-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('non-secret canaries precede two independent keys; no implicit replacement', t => {
  assert.notEqual(uid, 0, 'run synthetic checks unprivileged');
  const dir = fixture(t);
  const run = a => operate(a, dir, uid, gid);
  assert.throws(() => run('issue'));
  assert.deepEqual(fs.readdirSync(dir), []);
  run('canary'); run('check-canary');
  assert.throws(() => run('canary'));
  for (const n of names) {
    const p = path.join(dir, n);
    assert.match(fs.readFileSync(p, 'utf8'), /NONSECRET backup canary/);
    assert.equal(fs.statSync(p).mode & 0o777, 0o400);
  }
  const pub = run('issue');
  assert.equal(pub.length, 64);
  assert.notDeepEqual(pub.subarray(0, 32), pub.subarray(32));
  assert.deepEqual(run('public'), pub);
  assert.throws(() => run('issue'));
  run('destroy');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('wrong identity, wrong modes, symlinks, hardlinks and ACL are refused', t => {
  const dir = fixture(t);
  const p = path.join(dir, names[0]);
  const outside = path.join(dir, '..', path.basename(dir) + '-outside');
  fs.writeFileSync(outside, 'untouched', { mode: 0o400 });
  t.after(() => fs.rmSync(outside, { force: true }));
  assert.throws(() => operate('canary', dir, uid + 1, gid));
  fs.chmodSync(dir, 0o777);
  assert.throws(() => operate('canary', dir, uid, gid));
  fs.chmodSync(dir, 0o700);
  operate('canary', dir, uid, gid);
  fs.chmodSync(p, 0o644);
  assert.throws(() => operate('issue', dir, uid, gid));
  fs.chmodSync(p, 0o400);
  if (process.platform === 'darwin') {
    const user = execFileSync('/usr/bin/id', ['-un'], { encoding: 'utf8' }).trim();
    execFileSync('/bin/chmod', ['+a', `user:${user} allow read`, p]);
    assert.throws(() => operate('issue', dir, uid, gid));
    execFileSync('/bin/chmod', ['-N', p]);
  }
  fs.unlinkSync(p);
  fs.symlinkSync(outside, p);
  assert.throws(() => operate('issue', dir, uid, gid));
  fs.unlinkSync(p);
  fs.linkSync(outside, p);
  assert.throws(() => operate('issue', dir, uid, gid));
  operate('destroy', dir, uid, gid);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
});

test('path policy fails closed for writable paths, aliases and dangling links', t => {
  const dir = fixture(t);
  bash(load + `
    dir "$1" "$(id -u)" "$(id -g)" 700
    absent "$1/new"
    ln -s "$1/new" "$1/dangling"
    if absent "$1/dangling"; then exit 2; fi
    if (dir "$1/dangling" "$(id -u)" "$(id -g)" 700); then exit 3; fi
    chmod 777 "$1"
    if (dir "$1" "$(id -u)" "$(id -g)" 700); then exit 4; fi
    ln -s /Library "$1/alias"
    if (trusted_parent "$1/alias"); then exit 5; fi
  `, [here, dir]);
});

test('backup parser rejects failure, included, extra output and wrong path', () => {
  bash(load + `
    excluded_result '[Excluded]  /Library/StationDialogue/private' "$private"
    for bad in '[Included]  /Library/StationDialogue/private' \
      '[Excluded] /somewhere/else' '[Excluded] extra /Library/StationDialogue/private' \
      $'[Excluded] /a\\n[Excluded] /Library/StationDialogue/private'; do
      if excluded_result "$bad" "$private"; then exit 7; fi
    done
  `, [here]);
});

test('IsHidden 26.2 accepts only the confirmed native line and only exact value 1', () => {
  bash(load + `
    is_hidden_result 26.2 $'dsAttrTypeNative:IsHidden: 1\\n.'
    is_hidden_result 27.2.1 $'IsHidden: 1\\n.'
    for bad in '' $'IsHidden: 1\\n.' $'dsAttrTypeNative:IsHidden: 0\\n.' \
      $'dsAttrTypeNative:IsHidden: 01\\n.' $'dsAttrTypeNative:IsHidden: true\\n.' \
      $'dsAttrTypeNative:IsHidden: 1 1\\n.' $'dsAttrTypeStandard:IsHidden: 1\\n.' \
      $'dsAttrTypeNative:IsHidden: 1\\nOther: 1\\n.' $'dsAttrTypeNative:IsHidden: 1\\n\\n.'; do
      if is_hidden_result 26.2 "$bad"; then exit 7; fi
    done
    if is_hidden_result 26.2.1 $'dsAttrTypeNative:IsHidden: 1\\n.'; then exit 8; fi
  `, [here]);
});

test('authentication is independent of IsHidden and requires both disabled marker and policy denial', () => {
  bash(load + `
    read_user_attr() { printf '%s\\n' "$auth"; return "\${ds_rc:-0}"; }
    policy_denies() { policy_result_denies "$policy_rc" "$policy" || die 'no policy denial'; }
    auth='AuthenticationAuthority: ;DisabledUser;'
    policy='User <_stationdialogue> is not allowed to authenticate: account disabled'
    policy_rc=1
    recovery_auth_ok
    for bad in '' 'No such key: AuthenticationAuthority' \
      'AuthenticationAuthority: ;ShadowHash;' 'AuthenticationAuthority: ;DisabledUser; ;ShadowHash;'; do
      if (auth=$bad; recovery_auth_ok); then exit 2; fi
    done
    if (ds_rc=2; recovery_auth_ok); then exit 3; fi
    if (policy_rc=0; recovery_auth_ok); then exit 4; fi
    if (policy='service unavailable'; recovery_auth_ok); then exit 5; fi
  `, [here]);
});

test('partial recovery flow is audit-only until both gates pass, and canary-only afterward', t => {
  const dir = fixture(t);
  const script = load + `
    legacy_stage=$PWD/original; recovery_stage=$PWD/fresh; stage=$recovery_stage
    os_version=26.2
    mkdir "$legacy_stage" "$recovery_stage"; cd "$stage"
    dir() { [[ -d $1 && ! -L $1 ]] || die 'bad stage'; }
    verify_bundle() { [[ $1 == new ]] || die 'wrong new digest'; }
    write_configs() { touch sender.false.json sender.true.json sender.plist generated.sha256; }
    verify_configs() { [[ -f generated.sha256 ]] || die 'missing manifest'; }
    read_recovery_state() { [[ $1 == original && ! -e drift ]] || die 'partial fingerprint mismatch'; }
    auth_missing() { :; }
    recovery_auth_ok() { [[ -e disabled ]] || die 'disablement blocker'; }
    stage_private_canaries() { touch canary; }
    recovery_is_hidden audit new original ISHIDDEN-STOP-REVIEWED
    [[ ! -e canary && ! -e $legacy_stage/.lock ]]
    if (recovery_is_hidden resume old original ISHIDDEN-STOP-REVIEWED); then exit 3; fi
    if (recovery_is_hidden resume new unknown ISHIDDEN-STOP-REVIEWED); then exit 4; fi
    if (recovery_is_hidden resume new original ISHIDDEN-STOP-REVIEWED); then exit 5; fi
    [[ ! -e canary && ! -e $legacy_stage/.lock ]]
    touch disabled drift
    if (recovery_is_hidden resume new original ISHIDDEN-STOP-REVIEWED); then exit 6; fi
    [[ ! -e canary ]]; rm drift
    mkdir "$legacy_stage/.lock"
    if (recovery_is_hidden resume new original ISHIDDEN-STOP-REVIEWED); then exit 7; fi
    rmdir "$legacy_stage/.lock"
    recovery_is_hidden resume new original ISHIDDEN-STOP-REVIEWED
    [[ -e canary && ! -e $legacy_stage/.lock ]]
    host() { :; }; regular() { :; }; issue() { touch keys; }; activate() { touch job; }
    if (main issue) || (main activate ADAPTER-AND-CORE-READY); then exit 8; fi
    [[ ! -e keys && ! -e job ]]
  `;
  bash(script, [here], dir);
});

test('partial fingerprint rejects config/file drift, extra entries, private/plist and job', t => {
  const dir = fixture(t);
  bash(load + `
    root=$PWD/target; private=$root/private; plist=$PWD/job.plist; legacy_stage=$PWD/original
    mkdir -p "$root/app/"{bin,bridge,macos} "$root/trust" "$legacy_stage/payload"
    touch "$legacy_stage/"{.lock,bundle.tar,generated.sha256,installer.sh,sender.false.json,sender.plist,sender.true.json}
    for f in SHA256SUMS "\${files[@]}"; do touch "$legacy_stage/payload/$f"; done
    touch "$root/app/bin/node" "$root/app/macos/"{keys.mjs,sender.mjs} "$root/app/bridge/projection-protocol.mjs" "$root/trust/"{bridge-ca.pem,ha-ca.pem}
    write_configs; cp sender.false.json "$root/sender.json"
    legacy_artifacts() { :; }; account_common() { :; }; account_group_exact() { :; }
    installed_base() { [[ ! -s $root/app/bin/node ]] || die 'changed artifact'; }
    regular() { [[ -f $1 && ! -L $1 ]] || die 'unexpected file'; }
    job_absent() { [[ ! -e simulated-job ]] || die 'job present'; }; no_override() { :; }
    read_recovery_state original
    cp sender.true.json "$root/sender.json"
    if (read_recovery_state original); then exit 1; fi
    cp sender.false.json "$root/sender.json"
    echo tamper > "$root/app/bin/node"
    if (read_recovery_state original); then exit 2; fi
    : > "$root/app/bin/node"
    for p in "$private" "$plist" "$root/app/bin/.unexpected" "$legacy_stage/public.raw" simulated-job; do
      ln -s "$PWD/missing" "$p"
      # For the fake job, use a real marker; job existence is not a filesystem check in production.
      if [[ $p == simulated-job ]]; then rm "$p"; touch "$p"; fi
      if (read_recovery_state original); then exit 3; fi
      rm "$p"
    done
    read_recovery_state original
  `, [here], dir);
});

test('fresh config is disabled and the generated plist has no autostart', t => {
  const dir = fixture(t);
  bash(load + 'write_configs', [here], dir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'sender.false.json'))).enabled, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'sender.true.json'))).enabled, true);
  const data = fs.readFileSync(path.join(dir, 'sender.plist'), 'utf8');
  assert.match(data, /<key>Disabled<\/key><true\/>/);
  for (const k of ['InitGroups', 'RunAtLoad', 'KeepAlive']) assert.match(data, new RegExp(`<key>${k}</key><false/>`));
  assert.doesNotMatch(data, /Sockets|StartInterval|WatchPaths|MachServices/);
});

test('mocked launchd: require GO, bootstrap while off, explicit start, rollback on kick failure', t => {
  const dir = fixture(t);
  bash(load + `
    stage=$PWD
    plist=$PWD/job.plist
    root=$PWD
    regular() { :; }; match() { :; }; account_ok() { :; }; installed() { :; }
    paths_excluded() { :; }
    key_stage() { cat public.raw; }
    publish() { cp "$1" "$2"; }
    switch_config() { printf '%s\\n' "$1" > state; }
    launch() {
      printf '%s %s\\n' "$1" "$(cat state)" >> actions
      case $1 in
        print) if [[ -e loaded ]]; then return 0; else return 113; fi;;
        bootstrap) [[ $(cat state) == false ]] && touch loaded;;
        kickstart) return 7;;
        bootout) rm loaded;;
        disable|enable) return 0;;
      esac
    }
    write_configs
    : > core.pub; : > projection.pub; : > public.raw
    shasum -a 256 core.pub projection.pub > issued
    switch_config false
    if (activate BAD); then exit 8; fi
    [[ ! -e actions ]]
    if (activate ADAPTER-AND-CORE-READY); then exit 9; fi
    [[ ! -e loaded && ! -e $plist && $(cat state) == false ]]
  `, [here], dir);
  assert.equal(fs.readFileSync(path.join(dir, 'actions'), 'utf8'),
    'print false\nenable false\nbootstrap false\nkickstart true\nprint true\ndisable true\nbootout true\nprint true\n');
});
