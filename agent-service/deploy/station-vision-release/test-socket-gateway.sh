#!/bin/sh
# Disposable OrbStack lab. Only synthetic config; no published ports or egress.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
d() { "${DOCKER:-$HOME/.orbstack/bin/docker}" --context orbstack "$@"; }
gw=station-openclaw:2026.11.8-station-voice-overlay-r1
stock=ghcr.io/openclaw/openclaw@sha256:3d081c5db1445fcd10b5e0826834511b1f75e974fa1c2a78a94cb81898bc9f23
agent=${1:?provide candidate Agent image}
name=openclaw-station-test
volume=station-vision-rpc-lab-$$
work=$(mktemp -d "${TMPDIR:-/tmp}/station-vision-lab.XXXXXXXX")
id= aid=
cleanup() { for c in "$aid" "$id"; do if [ -n "$c" ]; then d rm -f "$c" >/dev/null 2>&1 || :; fi; done; d volume rm "$volume" >/dev/null 2>&1 || :; rm -rf "$work"; }
trap cleanup EXIT
chmod 755 "$work"
mkdir "$work/other-plugin-path"
(cd "$root/plugin" && shasum -c SHA256SUMS)
cat > "$work/config.json" <<'JSON'
{"gateway":{"mode":"local","bind":"loopback","auth":{"mode":"token","token":"fixture-only"}},"agents":{"ownership":"explicit","entries":{"brain":{},"vision":{"model":{"primary":"fixture-one"}}}},"plugins":{"enabled":true,"load":{"paths":["/fixture/other-plugin-path"]},"slots":{"memory":"none"}},"cron":{"enabled":false},"hooks":{"enabled":false}}
JSON
d volume create "$volume" >/dev/null
d run --rm --network none --user 0:0 -v "$volume:/run/station-vision" --entrypoint sh "$gw" -ec 'chown 1000:31040 /run/station-vision; chmod 2750 /run/station-vision'
start() {
  id=$(d run -d --name "$name" --pull never --network none --entrypoint sh \
    -v "$work:/fixture:ro" "$@" "$gw" -ec 'src=/fixture/config.json; if [ -f /fixture/backup.json ]; then src=/fixture/rolled-back.json; cp /fixture/backup.json /home/node/.openclaw/openclaw.json.last-good; fi; cp "$src" /home/node/.openclaw/openclaw.json; exec node /app/openclaw.mjs gateway run --port 18789')
  for _ in $(seq 1 25); do
    if d exec "$id" node -e 'fetch("http://127.0.0.1:18789/readyz").then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))' >/dev/null 2>&1; then return; fi
    sleep 1
  done
  d logs "$id" 2>&1 | tail -12; return 1
}
stop() { d stop "$id" >/dev/null; d rm "$id" >/dev/null; id=; }
rpc() { d exec "$id" node /app/openclaw.mjs gateway call "$1" --url ws://127.0.0.1:18789 --token fixture-only --params "$2" --json; }
surface() {
  d inspect -f '{{json .HostConfig.PortBindings}}' "$id"
  d exec "$id" sh -c 'awk '\''$4=="0A"{print $2}'\'' /proc/net/tcp /proc/net/tcp6 | sort; for p in /readyz /healthz / /station.vision-model.get /api/station-vision-model; do curl -s -o /dev/null -w "%{http_code}\n" "http://127.0.0.1:18789$p"; done'
}
start
surface > "$work/before"
tools_ok=0
if rpc tools.effective '{"agentId":"brain","sessionKey":"agent:brain:stations"}' > "$work/tools-before.json"; then tools_ok=1; fi
stop
python3 - "$work/config.json" <<'PY'
import json,sys,pathlib
p=pathlib.Path(sys.argv[1]); c=json.loads(p.read_bytes()); c['plugins']['load']['paths'].append('/opt/station/plugins/station-vision-model'); c['plugins']['entries']={'station-vision-model':{'enabled':True}}; p.write_text(json.dumps(c))
PY
start -v "$root/plugin:/opt/station/plugins/station-vision-model:ro" -v "$volume:/run/station-vision"
surface > "$work/after"; cmp "$work/before" "$work/after"
if [ "$tools_ok" = 1 ] && rpc tools.effective '{"agentId":"brain","sessionKey":"agent:brain:stations"}' > "$work/tools-after.json"; then
  python3 - "$work" <<'PY'
import json,sys,pathlib
root=pathlib.Path(sys.argv[1])
def names(label):
    groups=json.loads((root/f'tools-{label}.json').read_bytes())['groups']
    return sorted(t.get('name') or t['id'] for g in groups for t in g['tools'])
a,b=names('before'),names('after'); assert a and a==b
print(f'Synthetic brain tool names unchanged: {len(a)} (no production MCP baseline)')
PY
else
  echo 'Tool inventory unavailable on the synthetic Gateway; full brain comparison not certified'
fi
echo 'Published ports, TCP listeners and sampled HTTP routes unchanged'
aid=$(d run -d --network none --group-add 31040 -v "$volume:/run/station-vision:ro" --entrypoint sleep "$agent" 180)
for c in "$id" "$aid"; do d exec "$c" sh -ec 'id; stat -c "%a %u:%g %F" /run/station-vision /run/station-vision/model.sock'; done
request='{"method":"station.vision-model.get","params":{}}'
readmodel() { d exec "$1" node --input-type=module -e 'import net from "node:net"; const s=net.createConnection("/run/station-vision/model.sock"); s.on("error",()=>process.exit(2)); s.on("connect",()=>s.write(process.argv[1]+"\n")); s.on("data",x=>process.stdout.write(x));' "${2:-$request}"; }
test "$(readmodel "$aid")" = '{"modelRef":"fixture-one"}'
test "$(readmodel "$id")" = '{"modelRef":"fixture-one"}'
for invalid in '{"method":"bad","params":{}}' '{"method":"station.vision-model.get","params":{},"extra":1}'; do test -z "$(readmodel "$aid" "$invalid")"; done
d run --rm --network none --user 31041:31041 --cap-drop ALL -v "$volume:/run/station-vision:ro" --entrypoint node "$agent" -e 'const s=require("node:net").createConnection("/run/station-vision/model.sock"); s.on("connect",()=>process.exit(1)); s.on("error",e=>process.exit(e.code==="EACCES"?0:1))'
# Force a more permissive socket than bind's default to test the directory gate alone.
d exec "$id" chmod 777 /run/station-vision/model.sock
d run --rm --network none --user 31041:31041 --cap-drop ALL -v "$volume:/run/station-vision:ro" --entrypoint node "$agent" -e 'const s=require("node:net").createConnection("/run/station-vision/model.sock"); s.on("connect",()=>process.exit(1)); s.on("error",e=>process.exit(e.code==="EACCES"?0:1))'
d exec "$id" chmod 660 /run/station-vision/model.sock
echo 'Directory 2750 denies access even with socket mode 0777'
d run --rm --network none --entrypoint sh "$agent" -ec 'test ! -e /run/station-vision/model.sock'
test ! -e /run/station-vision/model.sock
echo 'Allowed UIDs, malformed requests and no-group denial passed'
patch_model() {
  rpc config.get '{}' > "$work/reply"
  params=$(python3 - "$work/reply" "$1" <<'PY'
import json,sys
s=json.load(open(sys.argv[1])); print(json.dumps({'baseHash':s['hash'],'raw':json.dumps({'agents':{'entries':{'vision':{'model':{'primary':sys.argv[2] or None}}}}})}))
PY
)
  rpc config.patch "$params" > "$work/result"
}
expect_model() {
  for _ in $(seq 1 10); do
    if [ "$(readmodel "$aid")" = "$1" ]; then return; fi
    sleep 1
  done
  echo 'Applied model did not match expected value' >&2
  return 1
}
patch_model fixture-two
expect_model '{"modelRef":"fixture-two"}'
patch_model ''
expect_model '{"modelRef":null}'
rpc config.get '{}' > "$work/reply"
params=$(python3 - "$work/reply" <<'PY'
import json,sys
s=json.load(open(sys.argv[1])); print(json.dumps({'baseHash':s['hash'],'raw':json.dumps({'agents':{'entries':{'vision':{'model':{'primary':'fixture-two','fallbacks':['fixture-three']}}}}})}))
PY
)
rpc config.patch "$params" > "$work/result"
expect_model '{"modelRef":null}'
echo 'Model with a second key returned null'
echo 'Live config.patch switch and clear passed (RPC, not browser)'
rpc config.get '{}' > "$work/reply"
params=$(python3 - "$work/reply" <<'PY'
import json,sys
s=json.load(open(sys.argv[1])); print(json.dumps({'baseHash':s['hash'],'raw':json.dumps({'plugins':{'load':{'paths':['/fixture/other-plugin-path']},'entries':{'station-vision-model':None}}})}))
PY
)
if rpc config.patch "$params" > "$work/result" 2>&1; then
  echo 'Unexpectedly accepted path removal without replacePaths' >&2; exit 1
fi
grep -q 'would remove entries.*plugins.load.paths' "$work/result"
echo 'Gateway rejects production rollback array removal without replacePaths; stop'
# Laboratory-only cleanup to verify stock Gateway boot, not the production procedure.
rpc config.get '{}' > "$work/reply"
params=$(python3 - "$work/reply" <<'PY'
import json,sys
s=json.load(open(sys.argv[1])); print(json.dumps({'baseHash':s['hash'],'replacePaths':['plugins.load.paths'],'raw':json.dumps({'plugins':{'load':{'paths':['/fixture/other-plugin-path']},'entries':{'station-vision-model':None}},'agents':{'entries':{'vision':{'model':{'primary':'fixture-one'}}}}})}))
PY
)
rpc config.patch "$params" > "$work/result"
rpc config.get '{}' > "$work/reply"
d exec "$id" cat /home/node/.openclaw/openclaw.json > "$work/rolled-back.json"
python3 - "$work/rolled-back.json" <<'PY'
import json,sys
c=json.load(open(sys.argv[1])); p=c['plugins']; assert p['load']['paths']==['/fixture/other-plugin-path']; assert 'station-vision-model' not in p.get('entries',{}); assert c['agents']['entries']['vision']['model']['primary']=='fixture-one'
PY
stop
d exec "$aid" test ! -e /run/station-vision/model.sock
for kind in file fifo symlink; do
  d run --rm --network none -v "$volume:/run/station-vision" --entrypoint sh "$gw" -ec '
    cd /run/station-vision
    case "$1" in file) printf sentinel >model.sock;; fifo) mkfifo model.sock;; symlink) ln -s /missing-target model.sock;; esac' sh "$kind"
  start -v "$root/plugin:/opt/station/plugins/station-vision-model:ro" -v "$volume:/run/station-vision"
  d logs "$id" 2>&1 | grep -q 'station-vision-model: отказ'
  d exec "$id" sh -ec 'p=/run/station-vision/model.sock; case "$1" in file) test "$(cat "$p")" = sentinel;; fifo) test -p "$p";; symlink) test "$(readlink "$p")" = /missing-target;; esac; test ! -S "$p"' sh "$kind"
  stop
  d run --rm --network none -v "$volume:/run/station-vision" --entrypoint rm "$gw" /run/station-vision/model.sock
done
echo 'Regular file, FIFO and symlink preserved on refusal'
cp "$work/config.json" "$work/backup.json"
gw=$stock
start
d exec "$id" test ! -e /run/station-vision/model.sock
d exec "$id" test ! -e /opt/station/plugins/station-vision-model
echo 'Stock Gateway ready with clean live config, no bind and stale last-good seeded at startup'
