#!/usr/bin/env bash
# コンテナイメージを、deploy/base と同じ制限（書き込めないルート、権限なし、UID 1000）で動かして確かめる。
# 使い方: deploy/test-image.sh イメージ名
set -euo pipefail

image="$1"
name="du-et-yourself-test-$$"
redis_image="${REDIS_IMAGE:-redis:8.2.13}"
limits=(--read-only --tmpfs /tmp:mode=1777 --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges)

config="$(mktemp -d)"
cleanup() {
  docker rm --force "${name}" "${name}-relay" "${name}-redis" >/dev/null 2>&1 || true
  docker network rm "${name}" >/dev/null 2>&1 || true
  rm -rf "${config}"
}
trap cleanup EXIT

cat > "${config}/config.yaml" <<'YAML'
models:
  claude: { plugin: claude-pro, model: claude-opus-5-6, maxRunsPerDay: 1 }
bots:
  - { id: secretary, name: 秘書, llm: claude, systemPrompt: 確認用 }
store: { plugin: none }
auth: { plugin: password, users: [{ id: alice, name: Alice }] }
YAML
chmod -R a+rX "${config}"

docker network create "${name}" >/dev/null
docker run --detach --name "${name}-redis" --network "${name}" "${redis_image}" \
  redis-server --appendonly yes --maxmemory-policy noeviction >/dev/null
docker run --detach --name "${name}" --network "${name}" "${limits[@]}" \
  --volume "${config}:/etc/du-et-yourself:ro" \
  --env CONFIG_PATH=/etc/du-et-yourself/config.yaml \
  --env REDIS_URL="redis://${name}-redis:6379" \
  --env CLAUDE_CODE_OAUTH_TOKEN=dummy \
  --env LOGIN_PASSWORD_ALICE=dummy-password \
  --env TZ=Asia/Tokyo \
  --publish 127.0.0.1::8080 "${image}" >/dev/null

address="$(docker port "${name}" 8080/tcp)"
get() { curl --silent --show-error --fail --noproxy 127.0.0.1 --header 'Host: localhost:8080' --header "Cookie: ${cookie:-}" "${@:2}" "http://${address}$1"; }

for _ in $(seq 30); do
  if get /healthz >/dev/null 2>&1; then break; fi
  sleep 1
done
if ! get /healthz >/dev/null; then
  docker logs "${name}"
  exit 1
fi
echo "起動した"

test "$(docker exec "${name}" date +%z)" = +0900
docker logs "${name}" 2>&1 | grep '"timeZone":"Asia/Tokyo"' | grep --quiet '^{"@timestamp":"[^"]*+09:00"'
echo "TZ で決めたタイムゾーンで動いている"

for path in / /api/status /_next/static/none.js; do
  status="$(get "${path}" --no-fail --output /dev/null --write-out '%{http_code}')"
  [[ "${status}" == 303 || "${status}" == 401 ]]
done
cookie="$(get /auth/login --data 'username=alice&password=dummy-password' --output /dev/null --write-out '%header{set-cookie}' | cut -d ';' -f 1)"
[[ "${cookie}" == dey_session=?* ]]
get /api/status | grep --quiet '"user":{"id":"alice","name":"Alice"}'
echo "ログインするまでは断り、ログインすると開ける"

for path in / /chat/01234567-89ab-7def-8123-456789abcdef; do
  page="$(get "${path}")"
  [[ "${page}" == *"<html"* ]]
done
echo "画面を配信した"

# Claude Agent SDK が起動する Claude Code が、このイメージの OS で動くか。
docker exec --env HOME=/tmp "${name}" sh -c \
  '"$(find /app/node_modules/.pnpm -path "*claude-agent-sdk-linux*" -name claude -type f | head -n 1)" --version'

docker exec "${name}" ssh -V

# ページの本文を取り出す Worker が、実行に要る依存だけで動くか。
docker exec --workdir /app/plugins/search "${name}" node --input-type=module --eval '
  import { Worker } from "node:worker_threads";
  const worker = new Worker("/app/plugins/search/src/extract.ts", { env: {}, workerData: { body: Buffer.from("<p>本文</p>"), type: "text/html; charset=utf-8", url: "https://example.com/" } });
  worker.once("message", ({ page }) => process.exit(page?.text === "本文" ? 0 : 1));
'
echo "ページの本文を取り出せる"

# 作業環境から外へ出る口も、同じイメージで動く。
printf 'write: [octo/app]\nbranchPrefix: duet/\n' > "${config}/relay.yaml"
chmod a+r "${config}/relay.yaml"
docker run --detach --name "${name}-relay" --network "${name}" "${limits[@]}" --workdir /app/relay \
  --volume "${config}:/etc/du-et-yourself:ro" --env RELAY_CONFIG_PATH=/etc/du-et-yourself/relay.yaml --env GITHUB_TOKEN=dummy \
  --publish 127.0.0.1::8081 "${image}" >/dev/null
relay="$(docker port "${name}-relay" 8081/tcp)"
for _ in $(seq 30); do
  if curl --silent --fail --noproxy 127.0.0.1 "http://${relay}/healthz" >/dev/null; then break; fi
  sleep 1
done
status="$(curl --silent --noproxy 127.0.0.1 --output /dev/null --write-out '%{http_code}' "http://${relay}/git/octo/other/info/refs?service=git-upload-pack")"
[[ "${status}" == 403 ]]
echo "中継が動き、許していないリポジトリを断る"

docker stop --time 30 "${name}" >/dev/null
test "$(docker inspect --format '{{.State.ExitCode}}' "${name}")" = 0
echo "止める合図で正常に終わった"

docker logs "${name}" 2>&1 | docker run --rm --interactive --entrypoint node "${image}" --eval '
  const lines = require("node:fs").readFileSync(0, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  if (lines.length < 2) process.exit(1);
'
echo "ログはどの行も JSON"
