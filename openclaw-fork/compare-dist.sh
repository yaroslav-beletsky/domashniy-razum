#!/bin/sh
# Compare regular files emitted in /app/dist from two local build stages.
set -eu
test "$#" -eq 2
docker=${DOCKER:-$HOME/.orbstack/bin/docker}
work=$(mktemp -d "${TMPDIR:-/tmp}/station-dist-diff.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
inventory() {
  "$docker" --context orbstack run --rm -i --pull never --network none --read-only \
    --entrypoint node "$1" <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = '/app/dist';
for (const rel of fs.readdirSync(root, {recursive:true}).sort()) {
  const file = path.join(root, rel);
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) {
    console.log(JSON.stringify([rel, 'link', fs.readlinkSync(file)]));
  } else if (stat.isFile()) {
    console.log(JSON.stringify([rel, 'file', stat.mode & 0o7777, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]));
  }
}
JS
}
inventory "$1" > "$work/before"
inventory "$2" > "$work/after"
python3 - "$work/before" "$work/after" <<'PY'
import collections, json, pathlib, sys

def load(name):
    return {row[0]: row[1:] for row in map(json.loads, pathlib.Path(name).read_text().splitlines())}

before, after = map(load, sys.argv[1:])
delta = {'removed': sorted(before.keys() - after.keys()),
         'added': sorted(after.keys() - before.keys()),
         'changed': sorted(p for p in before.keys() & after.keys() if before[p] != after[p])}
for kind, names in delta.items():
    print(f'{kind}: {len(names)} {dict(collections.Counter(pathlib.Path(p).suffix for p in names))}', file=sys.stderr)
print(json.dumps(delta, indent=2))
PY
