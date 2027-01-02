import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ThreadDetail } from "@du-et-yourself/core/views";

/** クラスタの外から、画面と同じ API で Bot に頼み、作業場の Pod が借りられ、守られ、返されることを確かめる。 */
const { ORIGIN, REDIS_IP, API_SERVER } = process.env as Record<string, string>;
const WORK = "du-et-yourself-workspaces";

const kubectl = (...args: string[]) => execFileSync("kubectl", args, { encoding: "utf8" }).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(path: string, input?: object): Promise<ThreadDetail> {
  const response = await fetch(`${ORIGIN}/api/${path}`, input && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  assert.ok(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
  return response.json() as Promise<ThreadDetail>;
}

/** 指示を送り、答えを待つ。会話がなければ作る。 */
async function ask(threadId: string, text: string): Promise<string> {
  const id = randomUUID();
  const known = (await fetch(`${ORIGIN}/api/threads/${threadId}`)).ok;
  await api(known ? `threads/${threadId}/messages` : "threads", { id, text, ...(!known && { threadId, botId: "engineer" }) });
  for (const deadline = Date.now() + 300_000; Date.now() < deadline; await sleep(200)) {
    const { thread, messages } = await api(`threads/${threadId}`);
    const last = messages.at(-1)!;
    if (thread.state === "idle" && last.role !== "user") {
      assert.equal(last.role, "bot", last.text);
      return last.text.replace(/^終了コード: 0\n/, "");
    }
  }
  throw new Error(`答えが返りません: ${text}\n${kubectl("get", "sandboxclaims,sandboxes,pods", "-n", WORK, "-o", "wide")}`);
}

const shell = (threadId: string, command: string) => ask(threadId, `$ ${command}`);
const claims = () => kubectl("get", "sandboxclaims", "-n", WORK, "-o", "name").split("\n").filter((name) => name !== "");
const step = (text: string) => console.log(`✔ ${text}`);

const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];

let startedAt = Date.now();
assert.equal(await shell(first, "whoami; pwd; echo $BRANCH_PREFIX"), `bot\n/workspace/${first}\nduet/${first.slice(-12)}/`);
step(`初めて使うときに Pod を借り、SSH で入った（${Date.now() - startedAt} ミリ秒）`);

assert.match(await shell(first, "ls /var/run/secrets 2>&1 || true; id -u; grep NoNewPrivs /proc/self/status"), /No such file[^]*10000\n[^]*1$/);
step("Kubernetes のトークンはなく、root にも戻れない");

const closed = await shell(first, [
  "unset HTTPS_PROXY",
  "getent hosts github.com || echo DNS なし",
  ...[`${REDIS_IP}/6379`, `${API_SERVER}/6443`, "1.1.1.1/443"].map((target) => `timeout 4 bash -c '</dev/tcp/${target}' 2>/dev/null && echo 開いている ${target} || echo 閉じている`),
].join("; "));
assert.equal(closed, "DNS なし\n閉じている\n閉じている\n閉じている");
assert.equal(await shell(first, `curl -s -o /dev/null -w '%{http_code}' https://registry.npmjs.org/; echo; curl -s -o /dev/null https://example.com || echo 断られた`), "200\n断られた", await shell(first, "curl -sv https://registry.npmjs.org/ 2>&1 | head -c 1500; cat /etc/hosts; env | grep -i proxy"));
assert.match(await shell(first, "git ls-remote https://github.com/octo/hidden 2>&1 || true"), /403/);
step("外へは中継だけを通り、許した先だけに届く。Redis と Kubernetes の API には届かない");

for (const [verb, what, expected] of [
  ["create", "sandboxclaims.extensions.agents.x-k8s.io", "yes"], ["create", "pods", "no"], ["create", "pods/exec", "no"], ["get", "secrets", "no"],
  ["update", "sandboxtemplates.extensions.agents.x-k8s.io", "no"], ["create", "sandboxes.agents.x-k8s.io", "no"],
] as const) {
  let answer = "no";
  try { answer = kubectl("auth", "can-i", verb, what, "-n", WORK, "--as", "system:serviceaccount:du-et-yourself:orchestrator"); } catch { /* no のときは、終了コードが 1 になる */ }
  assert.equal(answer, expected, `${verb} ${what}`);
}
step("Orchestrator は、借りることと返すことだけができる");

await shell(first, "git init -qb main app && cd app && echo 残す > file && git add . && git -c user.name=a -c user.email=a@example.com commit -qm 一つ目 && echo 途中 >> file");
kubectl("delete", "sandboxclaim", "-n", WORK, `thread-${first}`);
startedAt = Date.now();
assert.equal(await shell(first, "cd app && cat file && git log --format=%s && git status --short"), "残す\n途中\n一つ目\n M file");
step(`Pod が消えても、push していない変更が戻る（${Date.now() - startedAt} ミリ秒）`);

await shell(second, "echo 二つ目");
assert.equal(claims().length, 2);
await shell(third, "echo 三つ目");
assert.deepEqual(claims().toSorted(), [second, third].map((id) => `sandboxclaim.extensions.agents.x-k8s.io/thread-${id}`).toSorted());
step("上限に達したら、一番長く使っていない作業場を返して借りる");
