#!/bin/sh
# MacBook (OrbStack) or Mac mini (DOCKER_CONTEXT=colima DOCKER=/opt/homebrew/bin/docker):
# two disposable containers, no published ports or egress.
# Acceptance of the direct scene-intent path over a poisoned shared session:
# three scene turns => three captures, three distinct JPEG, exactly one
# attachment on the right "Колонки" turn each, voice carries only the
# description; camera/model/describe failures produce honest refusals with
# no stale text and no false attachment. History is never cleaned.
#
# Requires an agent-service image with the direct scene scheme:
# scene.js exports sceneDirect, describe.js takes (alias, jpeg, question,
# signal), model-facade.js accepts createFacadeRouter(sceneRunner, directRunner).
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
docker=${DOCKER:-$HOME/.orbstack/bin/docker}
context=${DOCKER_CONTEXT:-orbstack}
d() { "$docker" --context "$context" "$@"; }
gw=${1:?укажите образ Gateway для приёмки}
agent=${2:?укажите образ agent-service со схемой direct scene}
for image in "$gw" "$agent"; do
  test "$(d image inspect -f '{{.Os}}/{{.Architecture}}' "$image")" = linux/arm64
done
cpus_gw=${LAB_CPUS_GW:-3}
cpus_agent=${LAB_CPUS_AGENT:-2}
# Gateway 2026.11 на старте пикует выше 2g (прод даёт 3g) — иначе OOM 137.
mem_gw=${LAB_MEM_GW:-3g}
mem_agent=${LAB_MEM_AGENT:-700m}
p=station-scene-direct-$$
# Каталог стенда — внутри $HOME: colima/OrbStack пробрасывают в VM только
# /Users, а $TMPDIR (/var/folders) в контейнер не доезжает.
lab=$(mktemp -d "$HOME/.station-scene-direct.XXXXXXXX")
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
cp "$root/station-scene-direct-fixture.mjs" "$lab/fixture.mjs"
mkdir -p "$lab/frames" "$lab/registry"
chmod 755 "$lab"
# Four distinct synthetic frames: one per successful capture, so every
# attachment hash must match its own turn.
python3 - "$lab/frames" <<'PY'
import os, sys
for i, rgb in enumerate([(200, 40, 40), (40, 180, 60), (40, 80, 220), (220, 180, 40)], 1):
    with open(os.path.join(sys.argv[1], f'f{i}.ppm'), 'wb') as f:
        f.write(b'P6\n80 80\n255\n' + bytes(rgb) * 6400)
PY
for i in 1 2 3 4; do
  sips -s format jpeg "$lab/frames/f$i.ppm" --out "$lab/frames/f$i.jpg" >/dev/null
  rm "$lab/frames/f$i.ppm"
done
# Registry mirrors prod: strict 8-channel parse, two named rooms.
cat > "$lab/registry/cameras.json" <<'EOF'
[
  {"camera_id":"nvr-1","recorder_id":"nvr","channel":1,"room_id":null,"enabled":false},
  {"camera_id":"nvr-2","recorder_id":"nvr","channel":2,"room_id":"кухня","enabled":true},
  {"camera_id":"nvr-3","recorder_id":"nvr","channel":3,"room_id":null,"enabled":false},
  {"camera_id":"nvr-4","recorder_id":"nvr","channel":4,"room_id":null,"enabled":false},
  {"camera_id":"nvr-5","recorder_id":"nvr","channel":5,"room_id":"гараж","enabled":false},
  {"camera_id":"nvr-6","recorder_id":"nvr","channel":6,"room_id":"кабинет","enabled":true},
  {"camera_id":"nvr-7","recorder_id":"nvr","channel":7,"room_id":null,"enabled":false},
  {"camera_id":"nvr-8","recorder_id":"nvr","channel":8,"room_id":null,"enabled":false}
]
EOF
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
d run --rm --network none --entrypoint sh -v "$p-state:/g" -v "$p-outbox:/o" "$agent" -c '
  mkdir -p /g/workspace-brain /g/media/dahua-outbox /g/media/outbound
  printf "Synthetic fixture only.\n" > /g/workspace-brain/AGENTS.md
  chown -R 1000:1000 /g /o'
d run -d --name "$p-gateway" --network "$p" --network-alias scene-gateway --memory "$mem_gw" --cpus "$cpus_gw" \
  --entrypoint node -e OPENCLAW_STATE_DIR=/home/node/.openclaw -e OPENCLAW_CONFIG_PATH=/lab/gateway.json \
  -e STATION_SCENE_RECEIPT_KEY="$receipt" -e STATION_SCENE_FACADE_COMPLETIONS_URL=http://scene-agent:4100/internal/openclaw/v1/chat/completions \
  -v "$lab:/lab" -v "$p-state:/home/node/.openclaw" -v "$p-outbox:/home/node/.openclaw/media/dahua-outbox:ro" \
  "$gw" /app/openclaw.mjs gateway run --port 18789 >/dev/null
for i in $(seq 1 36); do
  if d exec "$p-gateway" node -e 'fetch("http://127.0.0.1:18789/readyz",{signal:AbortSignal.timeout(700)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))' >/dev/null 2>&1; then break; fi
  if [ "$i" = 36 ]; then d logs "$p-gateway" 2>&1 | tail -15; exit 1; fi
  sleep 1
done
d run -d --name "$p-agent" --network "$p" --network-alias scene-agent --memory "$mem_agent" --cpus "$cpus_agent" \
  -e AGENT_SECRETS_DIR=/state -e AGENT_DB_PATH=/state/agent.db -e KEY_PEPPER=fixture-only \
  -e ALERTS_ENABLED=0 -e MCP_ENABLED=0 -e STATION_DESCRIBE_SCENE_ENABLED=1 -e STATION_MONITOR=0 \
  -e OPENCLAW_SHARED_AGENT=brain -e OPENCLAW_SHARED_STATIONS=fixture,fixture2 -e OPENCLAW_GATEWAY_TOKEN="$token" \
  -e OPENCLAW_BASE_URL=http://scene-gateway:18789 -e OPENCLAW_FACADE_TOKEN="$facade" \
  -e STATION_SCENE_RECEIPT_KEY="$receipt" -e MCP_DAHUA_TOKEN=fixture-only \
  -e LITELLM_BASE_URL=http://127.0.0.1:18080/v1 -e LITELLM_API_KEY=fixture-only \
  -v "$lab:/lab:ro" -v "$lab/registry:/mnt/station-vision-config:ro" \
  -v "$p-agent:/state" -v "$p-outbox:/mnt/station-vision-outbox" \
  --entrypoint node "$agent" /lab/fixture.mjs >/dev/null
for i in $(seq 1 60); do
  if d logs "$p-agent" 2>&1 | grep -q '"voiceMs"'; then break; fi
  if [ "$i" = 60 ] || [ "$(d inspect -f '{{.State.Running}}' "$p-agent")" != true ]; then
    d logs "$p-agent" 2>&1 | tail -20; d logs "$p-gateway" 2>&1 | tail -12; exit 1
  fi
  sleep 1
done
d logs "$p-agent" 2>&1 | grep '"voiceMs"' > "$lab/voice.json"
cat "$lab/voice.json"
rpc() {
  d exec "$p-gateway" node /app/openclaw.mjs gateway call "$1" --url ws://127.0.0.1:18789 --token "$token" --params "$2" --json
}
d exec "$p-gateway" node -e '
  const {DatabaseSync}=require("node:sqlite");
  const d=new DatabaseSync("/home/node/.openclaw/state/openclaw.sqlite",{readOnly:true});
  console.log(JSON.stringify(d.prepare("SELECT message_id,session_key FROM managed_outgoing_image_records").all()));
' > "$lab/records.json"
rpc chat.history '{"sessionKey":"agent:brain:stations","limit":50}' > "$lab/history.json"
rpc chat.history '{"sessionKey":"agent:brain:stations","limit":50}' > "$lab/reload.json"
d exec "$p-gateway" node --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  import { createHash } from "node:crypto";
  const read = (name) => JSON.parse(readFileSync(`/lab/${name}.json`, "utf8"));
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const records = read("records");
  assert.equal(records.length, 5);
  assert.ok(records.every((r) => r.session_key === "agent:brain:stations"));
  const frameSha = [1, 2, 3, 4].map((k) => sha(readFileSync(`/lab/frames/f${k}.jpg`)));
  assert.equal(new Set(frameSha).size, 4);
  const descriptions = [1, 2, 3, 4].map((k) => `Синтетическое описание кадра ${k}.`);
  const unclearText = "Не разобрать. Спроси ещё раз.";
  const refusals = ["Камера не ответила. Спроси ещё раз.", "Не могу описать. Спроси ещё раз.", "В какой комнате посмотреть?", "Там нет камеры. Назови другую комнату."];
  const check = (name) => {
    const messages = read(name).messages;
    const assistants = messages.filter((m) => m.role === "assistant");
    const textOf = (m) => m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    const imagesOf = (m) => m.content.filter((b) => b.type === "image" || b.type === "attachment" || b.type === "attachment_error");
    // Poisoned pair is present verbatim and carries no attachment.
    for (const t of ["Камера сейчас недоступна, попробуйте позже.", "В кабинете стоит ёлка, комната пуста."]) {
      const found = assistants.filter((m) => textOf(m) === t);
      assert.equal(found.length, 1, t);
      assert.equal(imagesOf(found[0]).length, 0, t);
    }
    // Every description: exactly one message, exactly one image, ids match records.
    const ids = [];
    for (const [i, t] of descriptions.entries()) {
      const found = assistants.filter((m) => textOf(m) === t);
      assert.equal(found.length, 1, t);
      const images = imagesOf(found[0]);
      assert.equal(images.length, 1, t);
      assert.match(images[0].artifactId, /^artifact_managed_image_/);
      ids.push({ k: i + 1, messageId: found[0].__openclaw.id, artifact: images[0] });
    }
    // Phrase 7: honest frame, useless description — the attachment stays.
    const unclear = assistants.filter((m) => textOf(m) === unclearText);
    assert.equal(unclear.length, 1);
    const unclearImages = imagesOf(unclear[0]);
    assert.equal(unclearImages.length, 1);
    ids.push({ k: 1, messageId: unclear[0].__openclaw.id, artifact: unclearImages[0] });
    assert.deepEqual(new Set(ids.map((x) => x.messageId)), new Set(records.map((r) => r.message_id)));
    // Refusals: honest text, no attachment, no stale description reuse.
    assert.equal(assistants.filter((m) => textOf(m) === "Камера не ответила. Спроси ещё раз.").length, 1);
    assert.equal(assistants.filter((m) => textOf(m) === "Не могу описать. Спроси ещё раз.").length, 2);
    assert.equal(assistants.filter((m) => textOf(m) === "В какой комнате посмотреть?").length, 1);
    assert.equal(assistants.filter((m) => textOf(m) === "Там нет камеры. Назови другую комнату.").length, 2);
    for (const m of assistants) if (refusals.includes(textOf(m))) assert.equal(imagesOf(m).length, 0);
    // Exactly five attachments in the whole session, each on its own turn.
    assert.equal(assistants.flatMap(imagesOf).length, 5);
    return ids;
  };
  const ids = check("history");
  check("reload");
  for (const { k, artifact } of ids) {
    const url = `http://127.0.0.1:18789${artifact.openUrl ?? artifact.url}`;
    const denied = await fetch(url);
    assert.ok([401, 403, 404].includes(denied.status));
    const allowed = await fetch(url, { headers: { authorization: `Bearer ${process.argv[1]}` } });
    assert.equal(allowed.status, 200);
    assert.equal(sha(Buffer.from(await allowed.arrayBuffer())), frameSha[k - 1]);
    const wrong = await fetch(url.replace("agent%3Abrain%3Astations", "agent%3Abrain%3Aother"), { headers: { authorization: `Bearer ${process.argv[1]}` } });
    assert.equal(wrong.status, 404);
  }
  console.log(JSON.stringify({ attachments: 5, distinctFrames: 4, unclearKeptAttachment: true, poisonedHistory: "overridden", unauthorized: "denied", wrongSession: 404, afterReload: true }));
' "$token"
echo 'Direct scene lab: PASS'
