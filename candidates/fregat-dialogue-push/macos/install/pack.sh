#!/bin/bash
# Unprivileged, offline. NODE must be the verified standalone Darwin arm64 Node 22.
set -euo pipefail
export PATH=/usr/bin:/bin LC_ALL=C
umask 077
die() { echo "pack: $*" >&2; exit 1; }
[[ $EUID != 0 && $# == 4 ]] || die 'usage (non-root): pack.sh NEW_OUTPUT_DIR NODE CORE_CA BRIDGE_CA'
out=$1 node=$2 core=$3 bridge=$4
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
for path in "$node" "$core" "$bridge"; do
  [[ -f $path && ! -L $path ]] || die 'inputs must be regular files, not links'
done
for path in "$core" "$bridge"; do
  bytes=$(/usr/bin/stat -f '%z' "$path")
  [[ $bytes -gt 0 && $bytes -le 32768 ]] || die 'CA file outside sender limits'
  ! /usr/bin/grep -q -e 'PRIVATE KEY' -- "$path" || die 'CA inputs cannot contain private keys'
  /usr/bin/openssl x509 -in "$path" -noout || die 'CA input is not a PEM certificate'
done
[[ ! -e $out && ! -L $out ]] || die 'output already exists'
/bin/mkdir -m 700 -- "$out"
out=$(cd -- "$out" && pwd -P)
tmp=$(/usr/bin/mktemp -d "$out/.pack.XXXXXXXX")
trap '/bin/rm -rf -- "$tmp"' EXIT
/bin/cp -X -- "$here/installer.sh" "$here/keys.mjs" "$tmp/"
/bin/cp -X -- "$here/../sender.mjs" "$tmp/sender.mjs"
/bin/cp -X -- "$here/../../bridge/projection-protocol.mjs" "$tmp/projection-protocol.mjs"
/bin/cp -X -- "$node" "$tmp/node"
# Check the bytes actually packaged. This is a loader-policy check, not provenance.
[[ $(/usr/bin/file -b "$tmp/node") == 'Mach-O 64-bit executable arm64'* ]] || die 'expected standalone arm64 Node'
/usr/bin/otool -l "$tmp/node" | /usr/bin/awk '
  $1 == "cmd" {
    cmd = $2
    if (cmd ~ /RPATH|DYLD_ENVIRONMENT/ || cmd == "LC_ID_DYLIB") bad = 1
  }
  $1 == "name" && cmd ~ /DYLIB|DYLINKER/ {
    if (cmd == "LC_LOAD_DYLINKER" && $2 == "/usr/lib/dyld") loader++
    else if (cmd ~ /^LC_(LOAD|LOAD_WEAK|REEXPORT|LAZY_LOAD|LOAD_UPWARD)_DYLIB$/ &&
      ($2 == "/usr/lib/libc++.1.dylib" || $2 == "/usr/lib/libSystem.B.dylib" ||
       $2 == "/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation" ||
       $2 == "/System/Library/Frameworks/Security.framework/Versions/A/Security")) deps++
    else bad = 1
  }
  END { if (bad || loader != 1 || deps == 0) exit 1 }
' || die 'Node loader/dependencies outside reviewed macOS system set'
/bin/cp -X -- "$core" "$tmp/ha-ca.pem"
/bin/cp -X -- "$bridge" "$tmp/bridge-ca.pem"
(
  cd -- "$tmp"
  printf '%s\n' \
    'e84a681f38155bcd8131dd3c56ec06df2c42b9a92914a9ef34ff3889aa63b2ff  sender.mjs' \
    '31e6d82971ab00cfc0ba155ff9f6650f5230b9303bd3ae8db1445b5cd4ccdf04  projection-protocol.mjs' \
    | /usr/bin/shasum -c -
  files=(installer.sh keys.mjs sender.mjs projection-protocol.mjs node ha-ca.pem bridge-ca.pem)
  /usr/bin/shasum -a 256 "${files[@]}" > SHA256SUMS
  COPYFILE_DISABLE=1 /usr/bin/tar --format ustar -cf ../stationdialogue-0.4.0.tar SHA256SUMS "${files[@]}"
)
cd -- "$out"
/usr/bin/shasum -a 256 stationdialogue-0.4.0.tar > bundle.sha256
/bin/cp -- "$tmp/SHA256SUMS" ./SHA256SUMS
/bin/cat bundle.sha256
