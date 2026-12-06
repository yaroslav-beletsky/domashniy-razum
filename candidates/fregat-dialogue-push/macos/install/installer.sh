#!/bin/bash
# Execute only from the sealed root stage described in DEVOPS-0.4.0.md.
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
umask 077
root=/Library/StationDialogue
legacy_stage=/private/var/root/StationDialogue-0.4.0
stage=$legacy_stage
recovery_stage=$legacy_stage-is-hidden-r1
legacy_installer_sha=4164debe261a4a8d774d863fc064365960e585114b27e9237639572bc684c0f9
os_version=''
label=local.station-dialogue.sender
job=system/$label
plist=/Library/LaunchDaemons/$label.plist
name=_stationdialogue
uid=450 gid=450
private=$root/private
node=$root/app/bin/node
files=(installer.sh keys.mjs sender.mjs projection-protocol.mjs node ha-ca.pem bridge-ca.pem)

die() { printf 'StationDialogue: %s\n' "$*" >&2; exit 1; }
absent() { [[ ! -e $1 && ! -L $1 ]]; }
clean_acl() {
  local listing
  listing=$(/bin/ls -lde "$1") || return 1
  [[ $listing != *$'\n'* && ${listing%% *} != *+* ]]
}
dir() {
  [[ ! -L $1 && -d $1 ]] && clean_acl "$1" &&
    [[ $(/usr/bin/stat -f '%u:%g:%Lp' "$1") == "$2:$3:$4" ]] || die "unsafe directory: $1"
}
regular() {
  [[ ! -L $1 && -f $1 ]] && clean_acl "$1" &&
    [[ $(/usr/bin/stat -f '%u:%g:%Lp:%l' "$1") == "0:0:$2:1" ]] || die "unsafe file: $1"
}
sha() { /usr/bin/shasum -a 256 < "$1" | /usr/bin/cut -d ' ' -f 1; }
match() { regular "$1" "$2"; [[ $(sha "$1") == "$3" ]] || die "digest mismatch: $1"; }
trusted_parent() {
  local meta mode
  if ! [[ -d $1 && ! -L $1 ]] || ! clean_acl "$1"; then die "unsafe ancestor: $1"; fi
  meta=$(/usr/bin/stat -f '%u:%Lp' "$1")
  mode=${meta#*:}
  if ! [[ $meta == 0:* && $mode =~ ^[0-7]{3}$ ]] || (( (8#$mode & 022) != 0 )); then die "unsafe ancestor: $1"; fi
}
host() {
  [[ $EUID == 0 && $(/usr/bin/uname -sm) == 'Darwin arm64' ]] || die 'root on arm64 macOS required'
  os_version=$(/usr/bin/sw_vers -productVersion)
  case $os_version in 26.*|27.*) ;; *) die 'unreviewed macOS version';; esac
  local p
  for p in / /Library /Library/LaunchDaemons /private /private/var /private/var/root /private/var/empty; do trusted_parent "$p"; done
  if [[ $0 == "$recovery_stage/installer.sh" ]]; then stage=$recovery_stage; fi
  dir "$stage" 0 0 700
  [[ $0 == "$stage/installer.sh" ]] || die 'invoke sealed installer by absolute path'
  cd -- "$stage"
}
verify_bundle() {
  [[ ${1:-} =~ ^[a-f0-9]{64}$ ]] || die 'expected reviewed bundle SHA-256'
  match "$stage/bundle.tar" 600 "$1"
  local want actual f extract=no
  want=$(printf '%s\n' SHA256SUMS "${files[@]}")
  actual=$(/usr/bin/tar -tf bundle.tar)
  [[ $actual == "$want" ]] || die 'unexpected tar inventory'
  if absent "$stage/payload"; then
    /bin/mkdir -m 700 "$stage/payload"
    extract=yes
  else
    [[ $stage == "$recovery_stage" ]] || die 'payload already staged'
    dir "$stage/payload" 0 0 700
  fi
  for f in SHA256SUMS "${files[@]}"; do
    # Streaming one member into a new regular file, never extracting paths/ACLs.
    if [[ $extract == yes ]]; then
      /usr/bin/tar -xOf bundle.tar "$f" > "payload/$f"
      regular "$stage/payload/$f" 600
    else
      local member_sha
      member_sha=$(/usr/bin/tar -xOf bundle.tar "$f" | /usr/bin/shasum -a 256 | /usr/bin/cut -d ' ' -f 1)
      match "$stage/payload/$f" 600 "$member_sha"
    fi
  done
  exact_entries "$stage/payload" SHA256SUMS "${files[@]}"
  local i=0 digest filename
  while IFS=' ' read -r digest filename; do
    [[ $i -lt ${#files[@]} && $digest =~ ^[a-f0-9]{64}$ && $filename == "${files[$i]}" ]] || die 'invalid SHA256SUMS'
    match "$stage/payload/$filename" 600 "$digest"
    i=$((i + 1))
  done < payload/SHA256SUMS
  [[ $i -eq ${#files[@]} ]] || die 'missing manifest entry'
  local ca size
  for ca in ha-ca.pem bridge-ca.pem; do
    size=$(/usr/bin/stat -f '%z' "payload/$ca")
    [[ $size -gt 0 && $size -le 32768 ]] || die 'CA file outside sender limits'
  done
  match "$stage/installer.sh" 600 "$(sha payload/installer.sh)"
  match "$stage/payload/sender.mjs" 600 e84a681f38155bcd8131dd3c56ec06df2c42b9a92914a9ef34ff3889aa63b2ff
  match "$stage/payload/projection-protocol.mjs" 600 31e6d82971ab00cfc0ba155ff9f6650f5230b9303bd3ae8db1445b5cd4ccdf04
}

verify_configs() {
  local f actual
  for f in sender.false.json sender.true.json sender.plist generated.sha256; do regular "$stage/$f" 600; done
  actual=$(/usr/bin/shasum -a 256 sender.false.json sender.true.json sender.plist)
  [[ $actual == "$(/bin/cat generated.sha256)" ]] || die 'generated config/plist digest mismatch'
}

map_ids() {
  local path=$1 attr=$2 number=$3 expect=$4 scope data result
  for scope in . /Search; do
    data=$(/usr/bin/dscl "$scope" -list "/$path" "$attr") || die "cannot enumerate $scope/$path"
    [[ -n $data ]] || die "empty $scope/$path"
    result=$(printf '%s\n' "$data" | /usr/bin/awk -v n="$name" -v id="$number" '$1==n || $NF==id {print $1 ":" $NF}')
    [[ $result == "$expect" ]] || die "collision or mismatch: $path ($scope)"
    data=$(/usr/bin/dscl "$scope" -list "/$path") || die "cannot list $scope/$path names"
    result=$(printf '%s\n' "$data" | /usr/bin/awk -v n="$name" 'tolower($0)==n {print}')
    if [[ -z $expect ]]; then [[ -z $result ]] || die "existing $path account/name"
    else [[ $result == "$name" ]] || die "ambiguous $path name"; fi
  done
}
account_free() {
  local scope users cached_user cached_group
  map_ids Users UniqueID "$uid" ''
  map_ids Groups PrimaryGroupID "$gid" ''
  for scope in . /Search; do
    users=$(/usr/bin/dscl "$scope" -list /Users PrimaryGroupID)
    [[ -n $users ]] || die "empty primary GID map ($scope)"
    [[ -z $(printf '%s\n' "$users" | /usr/bin/awk -v g="$gid" '$NF==g') ]] || die "primary GID already assigned ($scope)"
  done
  cached_user=$(/usr/bin/dscacheutil -q user -a uid "$uid")
  cached_group=$(/usr/bin/dscacheutil -q group -a gid "$gid")
  [[ -z $cached_user && -z $cached_group ]] || die 'cached UID/GID collision'
}
read_user_attr() { /usr/bin/dscl . -read "/Users/$name" "$@"; }
user_attr() {
  local got
  got=$(read_user_attr "$1") || die "cannot read account attribute: $1"
  [[ $got == "$1: $2" ]] || die "unexpected account attribute: $1"
}
is_hidden_result() {
  if [[ $1 == 26.2 ]]; then
    [[ $2 == $'dsAttrTypeNative:IsHidden: 1\n.' ]]
  else
    [[ $2 == $'IsHidden: 1\n.' ]]
  fi
}
account_common() {
  local g
  map_ids Users UniqueID "$uid" "$name:$uid"
  map_ids Groups PrimaryGroupID "$gid" "$name:$gid"
  [[ $(/usr/bin/id -u "$name") == "$uid" && $(/usr/bin/id -g "$name") == "$gid" ]] || die 'effective UID/GID mismatch'
  user_attr UniqueID "$uid"; user_attr PrimaryGroupID "$gid"
  user_attr UserShell /usr/bin/false; user_attr NFSHomeDirectory /var/empty
  user_attr Password '*'
  local hidden
  hidden=$(read_user_attr IsHidden && printf '.') || die 'cannot read account attribute: IsHidden'
  is_hidden_result "$os_version" "$hidden" || die 'unexpected account attribute: IsHidden'
  for g in admin wheel; do
    [[ $(/usr/bin/dsmemberutil checkmembership -U "$name" -G "$g") == 'user is not a member of the group' ]] || die "privileged or unresolved membership: $g"
  done
}
account_ok() {
  account_common
  user_attr AuthenticationAuthority ';DisabledUser;'
}
auth_missing() {
  local record
  record=$(/usr/bin/dscl -plist . -read "/Users/$name" AuthenticationAuthority dsAttrTypeNative:authentication_authority \
    | /usr/bin/plutil -convert json -o - -- -) || die 'cannot read AuthenticationAuthority as plist'
  [[ $record == '{}' ]] || die 'AuthenticationAuthority is not absent; refusing to replace it'
}
policy_result_denies() {
  local rc=$1 text=$2
  [[ $rc -ne 0 && $text == "User <$name> is not allowed to authenticate: "?* && $text != *$'\n'* ]]
}
policy_denies() {
  local rc=0 output
  output=$(/usr/bin/pwpolicy -n /Local/Default -u "$name" authentication-allowed 2>&1) || rc=$?
  policy_result_denies "$rc" "$output" || die 'cannot prove macOS account policy denies authentication'
}
account_group_exact() {
  local users scope record
  for scope in . /Search; do
    users=$(/usr/bin/dscl "$scope" -list /Users PrimaryGroupID)
    [[ $(printf '%s\n' "$users" | /usr/bin/awk -v g="$gid" '$NF==g {print $1 ":" $NF}') == "$name:$gid" ]] || die "GID used by another principal ($scope)"
  done
  record=$(/usr/bin/dscl -plist . -read "/Groups/$name" RecordName Password GroupMembers GroupMembership NestedGroups \
    | /usr/bin/plutil -convert json -o - -- -) || die 'cannot read dedicated group'
  printf '%s' "$record" | /usr/bin/perl -MJSON::PP -0777 -ne '
    my $j = decode_json($_);
    die "unexpected group attributes\n" unless ref($j) eq "HASH" && keys(%$j) == 2;
    for my $p ([RecordName=>"_stationdialogue"], [Password=>"*"]) {
      my $a = $j->{"dsAttrTypeStandard:" . $p->[0]};
      die "unexpected group value\n" unless ref($a) eq "ARRAY" && @$a == 1 && !ref($a->[0]) && $a->[0] eq $p->[1];
    }
  ' || die 'dedicated group has unexpected values or membership'
}
create_account() {
  local u=/Users/$name g=/Groups/$name
  account_free
  /usr/bin/dscl . -create "$g" PrimaryGroupID "$gid"
  /usr/bin/dscl . -create "$g" Password '*'
  /usr/bin/dscl . -create "$u" AuthenticationAuthority ';DisabledUser;'
  /usr/bin/dscl . -create "$u" Password '*'
  /usr/bin/dscl . -create "$u" UserShell /usr/bin/false
  /usr/bin/dscl . -create "$u" NFSHomeDirectory /var/empty
  /usr/bin/dscl . -create "$u" PrimaryGroupID "$gid"
  /usr/bin/dscl . -create "$u" IsHidden 1
  /usr/bin/dscl . -create "$u" UniqueID "$uid"
  account_ok
}
launch() { /bin/launchctl "$@"; }
job_absent() {
  local rc=0
  launch print "$job" >/dev/null 2>&1 || rc=$?
  [[ $rc == 113 ]] || die "job present or launchd query failed ($rc)"
}
no_override() {
  local listing
  listing=$(launch print-disabled system)
  [[ $listing == *'disabled services = {'* && $listing != *"$label"* ]] || die 'existing launchd override or unrecognized launchctl output; do not adopt'
}
empty_host() {
  if ! absent "$root" || ! absent "$plist"; then die 'existing StationDialogue path/plist (no adoption)'; fi
  job_absent; no_override; account_free
}
publish() {
  local src=$1 dest=$2 mode=$3
  absent "$dest" || die "refusing overwrite: $dest"
  /usr/bin/install -o root -g wheel -m "$mode" "$src" "$dest"
  match "$dest" "$mode" "$(sha "$src")"
}
write_configs() {
  local state
  for state in false true; do
    /bin/cat > "sender.$state.json" <<EOF
{
  "enabled": $state,
  "ca_file": "$root/trust/ha-ca.pem",
  "private_key_file": "$private/mac-ed25519.pem",
  "projection_ca_file": "$root/trust/bridge-ca.pem",
  "projection_private_key_file": "$private/projection-ed25519.pem"
}
EOF
    /usr/bin/perl -MJSON::PP -0777 -ne 'decode_json($_)' "sender.$state.json"
  done
  /bin/cat > sender.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>UserName</key><string>$name</string>
<key>GroupName</key><string>$name</string>
<key>InitGroups</key><false/>
<key>ProgramArguments</key><array><string>/usr/bin/env</string><string>-i</string>
<string>$node</string><string>$root/app/macos/sender.mjs</string><string>$root/sender.json</string></array>
<key>WorkingDirectory</key><string>$root</string>
<key>Disabled</key><true/>
<key>RunAtLoad</key><false/>
<key>KeepAlive</key><false/>
<key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string>
</dict></plist>
EOF
  /usr/bin/plutil -lint -- sender.plist >/dev/null
  /usr/bin/shasum -a 256 sender.false.json sender.true.json sender.plist > generated.sha256
}
installed_base() {
  local d
  verify_configs
  for d in "$root" "$root/app" "$root/app/bin" "$root/app/macos" "$root/app/bridge" "$root/trust"; do dir "$d" 0 0 755; done
  match "$node" 755 "$(sha payload/node)"
  match "$root/app/macos/sender.mjs" 644 "$(sha payload/sender.mjs)"
  match "$root/app/macos/keys.mjs" 644 "$(sha payload/keys.mjs)"
  match "$root/app/bridge/projection-protocol.mjs" 644 "$(sha payload/projection-protocol.mjs)"
  match "$root/trust/ha-ca.pem" 644 "$(sha payload/ha-ca.pem)"
  match "$root/trust/bridge-ca.pem" 644 "$(sha payload/bridge-ca.pem)"
  regular "$root/sender.json" 644
  local current; current=$(sha "$root/sender.json")
  [[ $current == "$(sha sender.false.json)" || $current == "$(sha sender.true.json)" ]] || die 'unknown config'
  if ! absent "$plist"; then match "$plist" 644 "$(sha sender.plist)"; fi
}
installed() {
  installed_base
  dir "$private" "$uid" "$gid" 700
}
as_sender() {
  # Fixed argv, clean environment, no shell, and no policy/delegation change.
  # shellcheck disable=SC2016
  /usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C /usr/bin/perl -MPOSIX -e '
    my ($u,$g,@args)=@ARGV;
    $) = "$g $g";
    POSIX::setgid($g) == 0 or die "setgid";
    POSIX::setuid($u) == 0 or die "setuid";
    die "identity" unless $< == $u && $> == $u && !grep { $_ != $g } split(/ /, "$( $)");
    chdir "/Library/StationDialogue" or die "chdir";
    exec {$args[0]} @args or die "exec";
  ' "$uid" "$gid" "$node" "$@"
}
key_stage() { as_sender "$root/app/macos/keys.mjs" "$1"; }
excluded_result() {
  [[ $1 =~ ^\[Excluded\][[:space:]]+([^[:space:]]+)$ && ${BASH_REMATCH[1]} == "$2" ]]
}
paths_excluded() {
  local p result
  for p in "$private" "$private/mac-ed25519.pem" "$private/projection-ed25519.pem"; do
    result=$(/usr/bin/tmutil isexcluded "$p") || die 'Time Machine query failed'
    excluded_result "$result" "$p" || die "Time Machine did not exclude $p"
  done
}
stage_canary() {
  case $os_version in 26.2|26.2.*) die 'fresh macOS 26.2 install blocked pending proven account disablement; use reviewed recovery only for the existing incident';; esac
  verify_bundle "$1"; empty_host; write_configs
  local d
  for d in "$root" "$root/app" "$root/app/bin" "$root/app/macos" "$root/app/bridge" "$root/trust"; do
    /bin/mkdir -m 755 "$d"; dir "$d" 0 0 755
  done
  publish payload/node "$node" 755
  publish payload/sender.mjs "$root/app/macos/sender.mjs" 644
  publish payload/keys.mjs "$root/app/macos/keys.mjs" 644
  publish payload/projection-protocol.mjs "$root/app/bridge/projection-protocol.mjs" 644
  publish payload/ha-ca.pem "$root/trust/ha-ca.pem" 644
  publish payload/bridge-ca.pem "$root/trust/bridge-ca.pem" 644
  publish sender.false.json "$root/sender.json" 644
  create_account
  stage_private_canaries
}
stage_private_canaries() {
  absent "$private" || die 'private already exists; refusing to touch it'
  /bin/mkdir -m 700 "$private"
  /usr/sbin/chown "$uid:$gid" "$private"
  installed; job_absent
  [[ $(as_sender --version) =~ ^v22\.[0-9]+\.[0-9]+$ ]] || die 'Node 22 required'
  as_sender -e 'const fs=require("node:fs"),tls=require("node:tls"),{X509Certificate}=require("node:crypto"); for (const p of process.argv.slice(1)) {const ca=fs.readFileSync(p,"ascii"), re=/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g, blocks=ca.match(re); if (!blocks || ca.replace(re, "").trim() || blocks.some(b=>!(new X509Certificate(b)).ca)) process.exit(1); tls.createSecureContext({ca,minVersion:"TLSv1.2"});}' "$root/trust/ha-ca.pem" "$root/trust/bridge-ca.pem"
  key_stage canary
  /usr/bin/tmutil addexclusion -p "$private" || die 'fixed Time Machine exclusion failed (check Full Disk Access)'
  printf '%s\n' 'fixed-path exclusion installed' > exclusion-installed
  paths_excluded
  printf '%s\n' 'canaries installed' > canaries-ready
  echo 'Only nonsecret canaries staged; no LaunchDaemon loaded or installed.'
}
legacy_artifacts() {
  [[ ${1:-} =~ ^[a-f0-9]{64}$ ]] || die 'expected original reviewed bundle SHA-256'
  dir "$legacy_stage" 0 0 700
  match "$legacy_stage/bundle.tar" 600 "$1"
  match "$legacy_stage/installer.sh" 600 "$legacy_installer_sha"
  dir "$legacy_stage/payload" 0 0 700
  local manifest_sha
  manifest_sha=$(/usr/bin/tar -xOf "$legacy_stage/bundle.tar" SHA256SUMS | /usr/bin/shasum -a 256 | /usr/bin/cut -d ' ' -f 1)
  match "$legacy_stage/payload/SHA256SUMS" 600 "$manifest_sha"
  match "$legacy_stage/payload/installer.sh" 600 "$legacy_installer_sha"
  local f
  for f in keys.mjs sender.mjs projection-protocol.mjs node ha-ca.pem bridge-ca.pem; do
    match "$legacy_stage/payload/$f" 600 "$(sha "$stage/payload/$f")"
  done
  for f in sender.false.json sender.true.json sender.plist generated.sha256; do
    match "$legacy_stage/$f" 600 "$(sha "$stage/$f")"
  done
}
exact_entries() {
  local path=$1; shift
  local actual expected
  # Include dotfiles; compare one fixed safe basename per line. Reject control
  # characters (ls escapes them) rather than letting a name mimic two entries.
  actual=$(/bin/ls -1Ab "$path") || die "cannot list $path"
  expected=$(printf '%s\n' "$@" | /usr/bin/sort)
  [[ $actual == "$expected" ]] || die "unexpected inventory: $path"
}
read_recovery_state() {
  legacy_artifacts "$1"
  exact_entries "$legacy_stage" .lock bundle.tar generated.sha256 installer.sh payload sender.false.json sender.plist sender.true.json
  exact_entries "$legacy_stage/payload" SHA256SUMS "${files[@]}"
  account_common; account_group_exact
  installed_base
  match "$root/sender.json" 644 "$(sha sender.false.json)"
  exact_entries "$root" app sender.json trust
  exact_entries "$root/app" bin bridge macos
  exact_entries "$root/app/bin" node
  exact_entries "$root/app/bridge" projection-protocol.mjs
  exact_entries "$root/app/macos" keys.mjs sender.mjs
  exact_entries "$root/trust" bridge-ca.pem ha-ca.pem
  if ! absent "$private" || ! absent "$plist"; then die 'private directory or plist exists; not the IsHidden stop'; fi
  job_absent; no_override
}
recovery_is_hidden() (
  [[ $stage == "$recovery_stage" ]] || die 'resume requires the separate sealed recovery stage'
  [[ $os_version == 26.2 ]] || die 'this recovery is scoped to macOS 26.2'
  local mode=$1 f present=0
  shift
  [[ ${3:-} == ISHIDDEN-STOP-REVIEWED ]] || die 'explicit review of the partial state required'
  dir "$legacy_stage" 0 0 700
  /bin/mkdir -m 700 "$legacy_stage/.lock" || die 'original stage locked; stop and inspect'
  trap '/bin/rmdir "$legacy_stage/.lock"' EXIT
  verify_bundle "$1"
  for f in sender.false.json sender.true.json sender.plist generated.sha256; do
    if ! absent "$stage/$f"; then present=$((present+1)); fi
  done
  if [[ $present == 0 ]]; then write_configs; else verify_configs; fi
  read_recovery_state "$2"
  case $mode in
    audit)
      auth_missing
      echo 'Verified partial state; authentication disablement is still a separate prerequisite. No canaries or keys.'
      ;;
    resume)
      # Never substitute Password '*', hidden status or false shell for a disable.
      recovery_auth_ok
      # This recovery revision is canary-only, even for later invocations.
      stage_private_canaries
      ;;
    *) die 'unknown recovery mode';;
  esac
)
recovery_auth_ok() {
  user_attr AuthenticationAuthority ';DisabledUser;'
  policy_denies
  user_attr AuthenticationAuthority ';DisabledUser;'
}
issue() {
  local line evidence
  account_ok; installed; job_absent
  regular "$stage/canaries-ready" 600
  if ! absent "$plist" || ! absent "$stage/issued" || ! absent "$stage/public.raw"; then die 'unexpected issue state'; fi
  match "$root/sender.json" 644 "$(sha sender.false.json)"
  key_stage check-canary; paths_excluded
  printf '%s\n' 'All applicable backups checked with these two canaries? Local/volume snapshots included in the decision?' \
    'If NO or unknown: enter nothing / abort. Otherwise paste: BACKUP-GO <SHA256-of-reviewed-evidence>' > /dev/tty
  IFS= read -r -t 900 line < /dev/tty || die 'backup approval not received; canaries only'
  evidence=${line#BACKUP-GO }
  [[ $line == "BACKUP-GO $evidence" && $evidence =~ ^[a-f0-9]{64}$ ]] || die 'backup gate closed; canaries only'
  account_ok; installed; job_absent; paths_excluded
  printf '%s\n' "$evidence" > backup-evidence.sha256
  if ! key_stage issue > public.raw; then
    key_stage destroy || true
    die 'key issuance failed; no keys published, inspect and purge this stage'
  fi
  [[ $(/usr/bin/stat -f '%z' public.raw) == 64 ]] || die 'unexpected public output length'
  if ! (paths_excluded); then
    key_stage destroy || true
    die 'post-issue Time Machine check failed; no keys published, inspect and purge this stage'
  fi
  /bin/dd if=public.raw of=core.pub bs=32 count=1 2>/dev/null
  /bin/dd if=public.raw of=projection.pub bs=32 skip=1 count=1 2>/dev/null
  /usr/bin/shasum -a 256 core.pub projection.pub > issued
  /bin/cat issued
  echo 'Keys created as sender; sender.json disabled and no LaunchDaemon installed. Export only core.pub and projection.pub.'
}
transport() {
  account_ok; installed; job_absent
  absent "$plist" || die 'refusing probe with published plist'
  match "$root/sender.json" 644 "$(sha sender.false.json)"
  if ! absent "$stage/tls-verified"; then regular "$stage/tls-verified" 600; /bin/rm "$stage/tls-verified"; fi
  # Handshake only, no write() or HTTP stack, no signing key or sender import.
  as_sender -e '
    const tls=require("node:tls"),fs=require("node:fs"),dns=require("node:dns/promises");
    const source="192.168.88.207",core="192.168.88.116",name="ha.home.ru";
    async function probe(host,port,identity,file,serverName) {
      await new Promise((resolve,reject)=>{
        const s=tls.connect({host,port,localAddress:source,servername:serverName,
          ca:fs.readFileSync(file),minVersion:"TLSv1.2",rejectUnauthorized:true,
          checkServerIdentity:(_,cert)=>tls.checkServerIdentity(identity,cert)});
        const timer=setTimeout(()=>s.destroy(new Error("timeout")),3500);
        s.once("error",reject).once("close",()=>clearTimeout(timer));
        s.once("secureConnect",()=>{
          const ok=s.authorized && s.localAddress===source && s.remoteAddress===host;
          s.destroy(); if(ok) resolve(); else reject(new Error("peer"));
        });
      });
    }
    (async()=>{
      const addresses=await new Promise((ok,fail)=>{
        const timer=setTimeout(()=>{console.error("Dialogue DNS timeout");process.exit(1);},3500);
        dns.lookup(name,{family:4,all:true}).then(ok,fail).finally(()=>clearTimeout(timer));
      });
      if(!addresses.length||addresses.some(x=>x.address!==core)) throw new Error("dns");
      await probe(source,4120,source,process.argv[1]);
      await probe(core,443,name,process.argv[2],name);
      console.log("Direct IPv4 TLS handshakes passed; verify Core-observed peer and WAN deny separately.");
    })().catch(()=>{console.error("Dialogue TLS-only probe refused");process.exitCode=1;});
  ' "$root/trust/bridge-ca.pem" "$root/trust/ha-ca.pem"
  printf '%s\n' 'direct TLS probe passed' > tls-verified
}
switch_config() {
  local tmp
  tmp=$(/usr/bin/mktemp "$root/.sender.XXXXXXXX")
  /bin/cat "sender.$1.json" > "$tmp"
  /bin/chmod 644 "$tmp"
  match "$tmp" 644 "$(sha "sender.$1.json")"
  /bin/mv -f "$tmp" "$root/sender.json"
}
deactivate() {
  regular "$stage/issued" 600 # proof this instance made it past the canary gate
  local rc=0
  launch print "$job" >/dev/null 2>&1 || rc=$?
  launch disable "$job"
  case $rc in
    0) launch bootout "$job" || die 'bootout failed: verify PID/launchd and revoke both remote keys immediately';;
    113) ;;
    *) die "launchd query failed ($rc); verify and revoke both remote keys immediately";;
  esac
  job_absent
  installed
  switch_config false
  if ! absent "$stage/tls-verified"; then regular "$stage/tls-verified" 600; /bin/rm "$stage/tls-verified"; fi
  if ! absent "$plist"; then /bin/rm "$plist"; fi
  echo 'Sender stopped and disabled; revoke remotely per runbook.'
}
activate() {
  [[ ${1:-} == ADAPTER-AND-CORE-READY ]] || die 'separate live readiness GO required'
  account_ok; installed; job_absent; paths_excluded
  absent "$plist" || die 'existing launch plist'
  match "$root/sender.json" 644 "$(sha sender.false.json)"
  regular "$stage/issued" 600
  regular "$stage/tls-verified" 600
  regular "$stage/core.pub" 600
  regular "$stage/projection.pub" 600
  regular "$stage/public.raw" 600
  [[ $(/usr/bin/shasum -a 256 core.pub projection.pub) == "$(/bin/cat issued)" ]] || die 'public artifact change'
  key_stage public | /usr/bin/cmp -s - public.raw || die 'public keys changed'
  # Until kickstart the pinned sender can only see enabled:false. No sockets,
  # timers, RunAtLoad or KeepAlive are configured to activate it implicitly.
  publish sender.plist "$plist" 644
  if ! launch enable "$job" || ! launch bootstrap system "$plist"; then
    deactivate; die 'launchd preparation failed; local job disabled'
  fi
  switch_config true
  if ! launch kickstart "$job" || ! launch print "$job" >/dev/null; then
    deactivate; die 'live start failed; local job disabled, revoke both remote keys'
  fi
  echo 'Live job kicked (not proof of delivery); verify status per runbook.'
}
purge() {
  account_ok; installed; job_absent
  absent "$plist" || die 'run deactivate first'
  if [[ $1 == ABANDON-CANARY ]]; then
    if ! absent "$stage/backup-evidence.sha256" || ! absent "$stage/public.raw"; then
      die 'issuance attempted: require confirmed remote revocation/non-publication'
    fi
  fi
  match "$root/sender.json" 644 "$(sha sender.false.json)"
  key_stage destroy
  /bin/rmdir "$private" # Leave the fixed-path exclusion in place intentionally.
  /bin/rm "$root/sender.json" "$root/trust/ha-ca.pem" "$root/trust/bridge-ca.pem" \
    "$root/app/bin/node" "$root/app/bridge/projection-protocol.mjs" "$root/app/macos/keys.mjs" "$root/app/macos/sender.mjs"
  /bin/rmdir "$root/app/macos" "$root/app/bridge" "$root/app/bin" "$root/app" "$root/trust" "$root"
  /usr/bin/dscl . -delete "/Users/$name"
  /usr/bin/dscl . -delete "/Groups/$name"
  echo 'Local install removed; fixed-path backup exclusion and disabled override retained. Sealed admin stage remains for manual removal.'
}

main() {
  host; regular "$stage/installer.sh" 600
  if [[ $stage == "$recovery_stage" ]]; then
    case ${1:-} in audit-is-hidden|resume-is-hidden) ;; *) die 'recovery stage is canary-only';; esac
  fi
  /bin/mkdir -m 700 "$stage/.lock" || die 'stage locked; do not override active installer'
  trap '/bin/rmdir "$stage/.lock"' EXIT
  case "${1:-}" in
    preflight) [[ $# == 1 ]]; empty_host; echo 'Host collision checks passed; backup gate not yet tested.';;
    prepare) [[ $# == 2 && $stage == "$legacy_stage" ]]; stage_canary "$2"; issue;;
    canary) [[ $# == 2 && $stage == "$legacy_stage" ]]; stage_canary "$2";;
audit-is-hidden) [[ $# == 4 ]]; recovery_is_hidden audit "$2" "$3" "$4";;
    resume-is-hidden) [[ $# == 4 ]]; recovery_is_hidden resume "$2" "$3" "$4";;
    issue) [[ $# == 1 ]]; issue;;
    transport) [[ $# == 2 && $2 == TLS-ONLY-GO ]]; transport;;
    activate) [[ $# == 2 ]]; activate "$2";;
    deactivate) [[ $# == 1 ]]; deactivate;;
    purge) [[ $# == 2 && ( $2 == REMOTE-KEYS-REVOKED || $2 == ABANDON-CANARY ) ]]; purge "$2";;
    *) die 'expected preflight, prepare, canary, audit-is-hidden, resume-is-hidden, issue, transport, activate, deactivate or purge';;
  esac
}
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
