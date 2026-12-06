#!/bin/sh
# MacBook only: two disposable containers, no published ports or egress.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
docker=${DOCKER:-$HOME/.orbstack/bin/docker}
d() { "$docker" --context orbstack "$@"; }
gw=${1:?укажите образ Gateway для приёмки}
agent=${2:-station-agent:station-voice-r1}
for image in "$gw" "$agent"; do
  test "$(d image inspect -f '{{.Os}}/{{.Architecture}}' "$image")" = linux/arm64
done
p=station-scene-fixture-$$
lab=$(mktemp -d "${TMPDIR:-/tmp}/station-scene-lab.XXXXXXXX")
clean() {
  d rm -f "$p-agent" "$p-gateway" >/dev/null 2>&1 || :
  for v in state outbox agent; do d volume rm "$p-$v" >/dev/null 2>&1 || :; done
  d network rm "$p" >/dev/null 2>&1 || :
  rm -rf "$lab"
}
trap clean EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
token=fixture-gateway-only
facade=fixture-facade-only
receipt=$(openssl rand -hex 32)
cp "$root/station-scene-fixture.mjs" "$lab/fixture.mjs"
chmod 755 "$lab"
python3 - "$lab/frame.ppm" <<'PY'
import sys
with open(sys.argv[1], 'wb') as f:
    f.write(b'P6\n80 80\n255\n' + bytes((20,110,220)) * 6400)
PY
sips -s format jpeg "$lab/frame.ppm" --out "$lab/frame.jpg" >/dev/null
rm "$lab/frame.ppm"
cat > "$lab/gateway.json" <<EOF
{
 "gateway":{"mode":"local","bind":"lan","auth":{"mode":"token","token":"$token"},"controlUi":{"enabled":true,"allowedOrigins":["http://127.0.0.1:18789"]},"http":{"endpoints":{"chatCompletions":{"enabled":true}}}},
 "agents":{"ownership":"explicit","defaults":{"model":{"primary":"fixture/station/home"},"skills":[]},"entries":{"brain":{"workspace":"/home/node/.openclaw/workspace-brain","skills":[]}}},
 "plugins":{"enabled":false,"slots":{"memory":"none"}},"hooks":{"enabled":false},"cron":{"enabled":false},
 "tools":{"profile":"minimal","alsoAllow":["read"],"toolSearch":false,"codeMode":false,"deny":["gateway"]},
 "session":{"reset":{"mode":"none"}},
 "models":{"providers":{"fixture":{"api":"openai-completions","baseUrl":"http://scene-agent:4100/internal/openclaw/v1","apiKey":"$facade","models":[{"id":"station/home","name":"Synthetic fixture","input":["text"]}]}}}
}
EOF
d network create --internal "$p" >/dev/null
for v in state outbox agent; do d volume create "$p-$v" >/dev/null; done
d run --rm --network none --entrypoint sh -v "$lab:/lab:ro" -v "$p-state:/g" -v "$p-outbox:/o" "$agent" -c '
  mkdir -p /g/workspace-brain /g/media/dahua-outbox /g/media/outbound
  printf "Synthetic fixture only.\n" > /g/workspace-brain/AGENTS.md
  cp /lab/frame.jpg /g/media/outbound/web.jpg
  chown -R 1000:1000 /g /o'
d run -d --name "$p-gateway" --network "$p" --network-alias scene-gateway --memory 2g --cpus 3 \
  --entrypoint node -e OPENCLAW_STATE_DIR=/home/node/.openclaw -e OPENCLAW_CONFIG_PATH=/lab/gateway.json \
  -e STATION_SCENE_RECEIPT_KEY="$receipt" -e STATION_SCENE_FACADE_COMPLETIONS_URL=http://scene-agent:4100/internal/openclaw/v1/chat/completions \
  -v "$lab:/lab:ro" -v "$p-state:/home/node/.openclaw" -v "$p-outbox:/home/node/.openclaw/media/dahua-outbox:ro" \
  "$gw" /app/openclaw.mjs gateway run --port 18789 >/dev/null
for i in $(seq 1 36); do
  if d exec "$p-gateway" node -e 'fetch("http://127.0.0.1:18789/readyz",{signal:AbortSignal.timeout(700)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))' >/dev/null 2>&1; then break; fi
  if [ "$i" = 36 ]; then d logs "$p-gateway" 2>&1 | tail -15; exit 1; fi
  sleep 1
done
d run -d --name "$p-agent" --network "$p" --network-alias scene-agent --memory 700m --cpus 2 \
  -e AGENT_SECRETS_DIR=/state -e AGENT_DB_PATH=/state/agent.db -e KEY_PEPPER=fixture-only \
  -e ALERTS_ENABLED=0 -e MCP_ENABLED=0 -e STATION_DESCRIBE_SCENE_ENABLED=1 -e STATION_MONITOR=0 \
  -e OPENCLAW_SHARED_AGENT=brain -e OPENCLAW_SHARED_STATIONS=fixture -e OPENCLAW_GATEWAY_TOKEN="$token" \
  -e OPENCLAW_BASE_URL=http://scene-gateway:18789 -e OPENCLAW_FACADE_TOKEN="$facade" \
  -e STATION_SCENE_RECEIPT_KEY="$receipt" -e LITELLM_BASE_URL=http://127.0.0.1:18080/v1 -e LITELLM_API_KEY=fixture-only \
  -v "$lab:/lab:ro" -v "$p-agent:/state" -v "$p-outbox:/mnt/station-vision-outbox" \
  --entrypoint node "$agent" /lab/fixture.mjs >/dev/null
for i in $(seq 1 35); do
  if d logs "$p-agent" 2>&1 | grep -q '"voiceMs"'; then break; fi
  if [ "$i" = 35 ] || [ "$(d inspect -f '{{.State.Running}}' "$p-agent")" != true ]; then
    d logs "$p-agent" 2>&1 | tail -20; d logs "$p-gateway" 2>&1 | tail -12; exit 1
  fi
  sleep 1
done
d logs "$p-agent" 2>&1 | grep '"voiceMs"' > "$lab/voice.json"
rpc() {
  d exec "$p-gateway" node /app/openclaw.mjs gateway call "$1" --url ws://127.0.0.1:18789 --token "$token" --params "$2" --json
}
d exec "$p-gateway" test ! -e /home/node/.openclaw/media/dahua-outbox/nvr-ch6-20261206-000000-ae05ef5d.jpg
d exec "$p-gateway" test ! -e /home/node/.openclaw/media/dahua-outbox/nvr-ch6-20261206-000001-ae05ef5e.jpg
d exec "$p-gateway" node -e '
  const {DatabaseSync}=require("node:sqlite");
  const d=new DatabaseSync("/home/node/.openclaw/state/openclaw.sqlite",{readOnly:true});
  console.log(JSON.stringify(d.prepare("SELECT message_id,session_key FROM managed_outgoing_image_records").all()));
' > "$lab/before.json"
rpc chat.history '{"sessionKey":"agent:brain:stations","limit":30}' > "$lab/history.json"
rpc chat.history '{"sessionKey":"agent:brain:stations","limit":30}' > "$lab/reload.json"
d exec "$p-gateway" node -e '
  const {DatabaseSync}=require("node:sqlite");
  const d=new DatabaseSync("/home/node/.openclaw/state/openclaw.sqlite",{readOnly:true});
  require("node:assert/strict").equal(d.prepare("SELECT count(*) AS n FROM managed_outgoing_image_records").get().n,1);
'
d exec "$p-gateway" node --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  import { createHash } from "node:crypto";
  const read=(name)=>JSON.parse(readFileSync(`/lab/${name}.json`,"utf8"));
  const { voiceMs, shots, sha }=read("voice");
  const records=read("before");
  assert.equal(records.length,1);
  assert.equal(records[0].session_key,"agent:brain:stations");
  for (const name of ["history","reload"]) {
    const messages=read(name).messages.filter(m=>m.role==="assistant");
    const wanted=messages.filter(m=>m.content.some(b=>b.text==="Синтетическое описание."));
    assert.equal(wanted.length,1);
    assert.ok(messages.some(m=>m.content.some(b=>b.text==="Описание без вложения.")));
    const [message]=wanted;
    assert.equal(message.__openclaw.id,records[0].message_id);
    const blocks=messages.flatMap(m=>m.content.filter(b=>b.type==="image" || b.type==="attachment" || b.type==="attachment_error"));
    assert.equal(blocks.length,1);
    const [image]=blocks;
    assert.ok(message.content.includes(image));
    assert.match(image.artifactId,/^artifact_managed_image_/);
    const url=`http://127.0.0.1:18789${image.openUrl ?? image.url}`;
    const denied=await fetch(url);
    assert.ok([401,403,404].includes(denied.status));
    const allowed=await fetch(url,{headers:{authorization:`Bearer ${process.argv[1]}`}});
    assert.equal(allowed.status,200);
    assert.equal(createHash("sha256").update(Buffer.from(await allowed.arrayBuffer())).digest("hex"),sha);
    const wrong=await fetch(url.replace("agent%3Abrain%3Astations","agent%3Abrain%3Aother"),{headers:{authorization:`Bearer ${process.argv[1]}`}});
    assert.equal(wrong.status,404);
    if(name==="reload")console.log(JSON.stringify({voiceMs,shots,messageId:records[0].message_id,attachments:1,neighborForgedAndMissingAttachments:0,authorized:allowed.status,unauthorized:denied.status,wrongSession:wrong.status,afterReload:true}));
  }
' "$token"
artifact=$(python3 - "$lab/reload.json" <<'PY'
import json,sys
m=json.load(open(sys.argv[1]))['messages']
print(next(b['artifactId'] for x in m if x['role']=='assistant' for b in x['content'] if b['type']=='image'))
PY
)
if ! rpc artifacts.download "{\"sessionKey\":\"agent:brain:stations\",\"artifactId\":\"$artifact\"}" > "$lab/download.json" 2> "$lab/download.err"; then
  sed -n '1,12p' "$lab/download.err" >&2
  sed -n '1,8p' "$lab/download.json" >&2
  exit 1
fi
python3 - "$lab/download.json" "$artifact" <<'PY'
import json,sys
result=json.load(open(sys.argv[1]))
assert result['artifact']['id']==sys.argv[2] and result['artifact']['mimeType']=='image/jpeg'
assert '/api/chat/media/outgoing/' in result['url']
PY
if rpc artifacts.download "{\"sessionKey\":\"agent:brain:other\",\"artifactId\":\"$artifact\"}" > /dev/null 2>&1; then
  echo 'Unexpected artifact access in a neighboring session' >&2
  exit 1
fi
echo 'WebChat artifact RPC: PASS'
rpc chat.send '{"sessionKey":"agent:brain:stations","message":"SYNTHETIC WEB","idempotencyKey":"scene-web-fixture"}' >/dev/null
for i in $(seq 1 10); do
  rpc chat.history '{"sessionKey":"agent:brain:stations","limit":30}' > "$lab/web.json"
  if python3 - "$lab/web.json" <<'PY'
import json,sys
m=json.load(open(sys.argv[1]))['messages']
sys.exit(not any(x['role']=='assistant' and any(b.get('text','').strip()=='Контроль WebChat.' for b in x['content']) and sum(b['type']=='image' for b in x['content'])==1 for x in m))
PY
  then echo 'WebChat regression: PASS'; exit 0; fi
  sleep 1
done
python3 - "$lab/web.json" <<'PY'
import json,sys
for m in json.load(open(sys.argv[1]))['messages'][-5:]:
    print(m['role'], [(b.get('type'), b.get('text'), b.get('code')) for b in m['content']])
PY
exit 1
