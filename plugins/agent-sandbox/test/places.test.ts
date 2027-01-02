import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { KubeConfig } from "@kubernetes/client-node";
import { passOf } from "@du-et-yourself/core/pass";
import type { ToolOutput } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import { startSshd } from "@du-et-yourself/plugin-ssh/testing";
import { Claims } from "../src/claims.ts";
import factory from "../src/index.ts";
import { Places, type PlacesOptions } from "../src/places.ts";
import { agentSandbox } from "../src/plugin.ts";
import { startCluster } from "./cluster.ts";

let sshd: Awaited<ReturnType<typeof startSshd>>;
before(async () => { sshd = await startSshd(); });
after(() => sshd.stop());

const [ALICE, BOB, CAROL] = ["a", "b", "c"].map((end) => `00000000-0000-7000-8000-00000000000${end}`) as [string, string, string];

async function start(t: TestContext, over: Partial<PlacesOptions> = {}) {
  const cluster = await startCluster(t);
  const root = await mkdtemp(join(tmpdir(), "dey-sandbox-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const kinds = [{ name: "typescript", pool: "ts", description: "Node.js" }, { name: "homelab", pool: "lab", description: "Ansible" }];
  const config = new KubeConfig();
  config.loadFromClusterAndUser({ name: "c", server: cluster.url, skipTLSVerify: true }, { name: "u" });
  const values = new Map<string, string>();
  const busy = new Set<string>();
  const who = { GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" };
  const create = () => {
    const places = new Places(new Claims(config, "work"), {
      shared: {
        get: async (key) => values.get(key) ?? null, set: async (key, value) => void values.set(key, value),
        delete: async (key) => void values.delete(key), increment: async () => 1,
      },
      busy: async (threadId) => busy.has(threadId),
    }, { kinds, port: sshd.place.port, max: 2, idleMs: 1_000, waitMs: 5_000, pollMs: 10, sweepMs: 60_000, maxSavedBytes: 1024 * 1024, ...over });
    const plugin = agentSandbox({
      places, kinds, login: { ...sshd.options, workspace: join(root, "work") }, secret: "s", scope: "open", guide: "決まり",
      environment: { HOME: root, BRANCH: "duet/{thread}/", PASS: "{threadId} {pass}", ...who },
    });
    const call = (name: string, input: object, threadId = ALICE, signal = new AbortController().signal): Promise<ToolOutput> => {
      const tool = plugin.tools.find((candidate) => candidate.name === name)!;
      return tool.run(tool.input.parse(input) as never, { threadId, signal, instructions: async () => [], watch: async () => {}, files: async () => [], share: async () => null, look: () => "" });
    };
    const sh = async (command: string, threadId = ALICE) => (await call("shell", { command }, threadId)).text.replace(/^終了コード: 0\n?/, "");
    return { places, plugin, call, sh };
  };
  const local = (script: string) => execFileSync("bash", ["-euc", script], { cwd: root, env: { ...process.env, ...who } }).toString();
  /** 新しい機械に替わったことにする。代わりの sshd は 1 つなので、作業フォルダーを消す。 */
  const wipe = () => void local("rm -rf work");
  return { cluster, values, busy, create, local, wipe, ...create() };
}

test("初めて使うときに借り、同じ会話では使い回し、会話ごとの値を渡す", async (t) => {
  const { cluster, sh, plugin } = await start(t);
  assert.equal(await sh("echo $BRANCH; echo $PASS"), `duet/00000000000a/\n${ALICE} ${passOf("s", ALICE, "open")}`);
  await sh("true");
  assert.deepEqual(cluster.asked, [`借りる thread-${ALICE} ts`]);
  const { metadata, spec } = cluster.claims.get(`thread-${ALICE}`);
  // 借りる側が書くのは、ここまで。中身は、クラスタに置いたひな形が決める。
  assert.deepEqual(Object.keys(metadata).sort(), ["creationTimestamp", "labels", "name", "namespace"]);
  assert.deepEqual(Object.keys(spec).sort(), ["lifecycle", "warmPoolRef"]);
  const hours = (Date.parse(spec.lifecycle.shutdownTime) - Date.now()) / 3_600_000;
  assert.ok(hours > 23.9 && hours <= 24 && spec.lifecycle.shutdownPolicy === "Delete");
  assert.match(plugin.guide!, /homelab: Ansible\n決まり/);
});

test("push していないコミットと変更、枝、今いる枝を、別の機械で元に戻す", async (t) => {
  const { sh, places, wipe, local, create, cluster, values } = await start(t);
  local(`git init -q --bare -b main up.git; git init -q -b main seed; cd seed
    echo 1 > a; echo 1 > gone; echo skip > .gitignore; git add .; git commit -qm 初め; git push -q ../up.git main`);
  await sh(`set -e; git clone -q "$HOME/up.git" app && cd app
    git switch -qc pushed && echo p > p && git add p && git commit -qm 送った && git push -qu origin pushed
    git switch -qc work && echo 2 > a && git commit -qam 送っていない
    echo しまう > a && git stash -q
    echo 3 > a && rm gone && mkdir "新 しい" && echo n > "新 しい/n" && echo s > skip && git add a
    mkdir ../own && cd ../own && git init -qb main && echo o > o`);
  const look = `cd app && git status -sb && git log --format=%s && cat a "新 しい/n" && ls && git stash show -p | grep しまう
    git branch --format='%(refname:short) %(upstream:short)'; git for-each-ref refs/saved refs/restored; cd ../own && cat o && git status --short`;
  const first = await sh(look);
  assert.equal(await places.settle(ALICE), null);
  assert.equal(await sh(look), first, "写しても、元は変わらない");
  await places.settle(ALICE);

  cluster.claims.clear();
  wipe();
  // 別の Pod の Orchestrator が続ける。
  const other = create();
  const restored = await other.sh(look);
  // index に入れたかどうかと、.gitignore の対象は残らない。
  assert.match(restored, /^## work\n M a\n D gone\n\?\? /);
  assert.equal(restored, first.replace(/^M {2}a$/m, " M a").replace(/^skip\n/m, ""));

  // 消えた写しの元を引きずらない。push した後はほとんど何も写さず、リポジトリを消したら写しも消す。
  await other.sh("cd app && git add -A && git commit -qm 全部 && git push -q origin work; rm -rf ../own");
  await other.places.settle(ALICE);
  assert.ok(values.get(`sandbox:saved:${ALICE}`)!.length < 5_000);
  await other.sh("rm -rf app");
  await other.places.settle(ALICE);
  assert.equal(values.has(`sandbox:saved:${ALICE}`), false);
});

test("clone した直後に、同じ大きさで書き換えた変更も写す", async (t) => {
  const { sh, places, wipe, cluster } = await start(t);
  // git は、大きさと秒までの時刻が前と同じファイルを、index がファイルより新しければ、読まずに「変わっていない」とする。
  await sh(`set -e; while [ "$(date +%N | sed 's/^0*//')" -gt 300000000 ]; do :; done
    git init -qb main app && cd app && echo 1 > a && git add a && git commit -qm 初め && echo 2 > a && touch -r .git/index a; sleep 1.1`);
  await places.settle(ALICE);
  cluster.claims.clear();
  wipe();
  assert.equal(await sh("cat app/a"), "2");
});

test("変更が大きすぎて写せない作業場は、返さずに利用者へ伝える", async (t) => {
  const { sh, places, cluster } = await start(t, { maxSavedBytes: 100_000 });
  await sh("git init -q app && head -c 300000 /dev/urandom > app/big");
  assert.match((await places.settle(ALICE))!, /1 MB あり、写しを残せません/);
  await places.sweep(Date.now() + 10_000);
  assert.ok(cluster.claims.has(`thread-${ALICE}`));
  await sh("rm app/big");
  assert.equal(await places.settle(ALICE), null);
  await places.sweep(Date.now() + 10_000);
  assert.deepEqual(cluster.asked.slice(1), [`返す thread-${ALICE}`]);
});

test("上限に達したら、一番長く動いていない会話の作業場を返して借りる。全部動いていれば空くまで待つ", async (t) => {
  const { sh, places, busy, cluster, call } = await start(t);
  busy.add(ALICE).add(BOB).add(CAROL);
  await sh("true", ALICE);
  await sh("true", BOB);
  const waiting = sh("echo はい", CAROL);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(cluster.asked.length, 2);
  await places.settle(BOB);
  busy.delete(BOB);
  assert.equal(await waiting, "はい");
  assert.deepEqual(cluster.asked.slice(2), [`返す thread-${BOB}`, `借りる thread-${CAROL} ts`]);

  // 待っている間に止められたら、すぐやめる。
  const abort = new AbortController();
  const stopped = call("shell", { command: "true" }, BOB, abort.signal);
  setTimeout(() => abort.abort(), 50);
  await assert.rejects(stopped, { name: "AbortError" });
});

test("しばらく動いていない作業場だけを返す", async (t) => {
  const { sh, places, busy, cluster } = await start(t);
  await sh("true", ALICE);
  await sh("true", BOB);
  busy.add(BOB);
  await places.sweep();
  assert.equal(cluster.asked.length, 2);
  await places.sweep(Date.now() + 2_000);
  assert.deepEqual(cluster.asked.slice(2), [`返す thread-${ALICE}`]);
});

test("種類を替えると、変更を引き継いで別の機械に替わる", async (t) => {
  const { call, sh, wipe, cluster } = await start(t);
  await sh("git init -qb main app && echo 1 > app/a");
  assert.deepEqual(await call("choose_workspace", { kind: "homelab" }), { ok: true, text: "次に使うときから、homelab の機械になります。" });
  wipe();
  assert.equal(await sh("cat app/a"), "1");
  await call("choose_workspace", { kind: "homelab" });
  assert.deepEqual(cluster.asked, [`借りる thread-${ALICE} ts`, `返す thread-${ALICE}`, `借りる thread-${ALICE} lab`]);
});

test("用意できなければ、Kubernetes の言う理由を付けて知らせる", async (t) => {
  const { cluster, call } = await start(t, { waitMs: 200 });
  cluster.stuck = true;
  await assert.rejects(call("shell", { command: "true" }), /作業場を用意できませんでした（QuotaExceeded: 上限です）/);
});

test("設定の書き間違いは、始める前に断る", () => {
  const context = { env: () => "key", shared: {}, busy: async () => false } as never;
  const settings = { namespace: "work", user: "mdc", hostKey: "ssh-ed25519 AAAA", workspace: "/workspace", max: 3, kinds: { ts: { pool: "ts", description: "Node.js" } } };
  assert.deepEqual(factory.create(settings, context).tools.map((tool) => tool.name), ["shell", "read_file", "write_file", "edit_file", "share_file"]);
  for (const wrong of [{ max: 0 }, { kinds: {} }, { kinds: { ts: { pool: "ts" } } }, { namespace: "" }, { idleMinutes: "x" }, { host: "x" }]) {
    assert.throws(() => factory.create({ ...settings, ...wrong }, context), ConfigError, JSON.stringify(wrong));
  }
});
