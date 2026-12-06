#!/bin/sh
# One authorized step on the Mac mini. Does not grant admin or sudo.
# Refuses to run unless invoked by root. Idempotent for the same account.
set -eu

name=_stationdialogue
uid=450
gid=450
shell=/usr/bin/false
home=/var/empty

if [ "$(id -u)" -ne 0 ]; then
  echo "need root; run: sudo $0" >&2
  exit 1
fi

case $(sw_vers -productVersion) in
  26.*) ;;
  *) echo "unexpected macos" >&2; exit 1 ;;
esac

if ! dscl . -read "/Groups/$name" PrimaryGroupID >/dev/null 2>&1; then
  dscl . -create "/Groups/$name"
  dscl . -create "/Groups/$name" PrimaryGroupID "$gid"
  dscl . -create "/Groups/$name" RealName "Station Dialogue"
  dscl . -create "/Groups/$name" Password '*'
else
  got=$(dscl . -read "/Groups/$name" PrimaryGroupID | awk '{print $2}')
  test "$got" = "$gid"
fi

if ! dscl . -read "/Users/$name" UniqueID >/dev/null 2>&1; then
  # Role account: name starts with _, UID 450-499, no -admin, no password prompt.
  sysadminctl -addUser "$name" -fullName "Station Dialogue" \
    -UID "$uid" -GID "$gid" -shell "$shell" -home "$home" -roleAccount \
    -password '*'
else
  got=$(dscl . -read "/Users/$name" UniqueID | awk '{print $2}')
  test "$got" = "$uid"
fi

dscl . -create "/Users/$name" UserShell "$shell"
dscl . -create "/Users/$name" NFSHomeDirectory "$home"
dscl . -create "/Users/$name" PrimaryGroupID "$gid"
dscl . -create "/Users/$name" AuthenticationAuthority ';'
dscl . -create "/Users/$name" Password '*'

dseditgroup -o edit -d "$name" -t user admin >/dev/null 2>&1 || true

test "$(dscl . -read "/Users/$name" UniqueID | awk '{print $2}')" = "$uid"
test "$(dscl . -read "/Users/$name" PrimaryGroupID | awk '{print $2}')" = "$gid"
test "$(dscl . -read "/Users/$name" UserShell | awk '{print $2}')" = "$shell"
test "$(dscl . -read "/Users/$name" NFSHomeDirectory | awk '{print $2}')" = "$home"
test "$(dscl . -read "/Users/$name" AuthenticationAuthority | awk '{print $2}')" = ";"
dscl . -read "/Groups/admin" GroupMembership | awk '{for (i = 2; i <= NF; i++) if ($i == "'"$name"'") exit 1}'

install -d -o "$name" -g "$name" -m 700 /Library/StationDialogue
install -d -o "$name" -g "$name" -m 700 /Library/StationDialogue/private
install -d -o root -g wheel -m 755 /Library/StationDialogue/app
install -d -o root -g wheel -m 755 /Library/StationDialogue/trust

echo "ok $name uid=$uid shell=$shell auth=disabled admin=no"
