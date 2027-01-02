import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { object } from "zod";
import { parseConfig, type Config } from "../src/config.ts";
import { createApp } from "../src/http/app.ts";
import { newId } from "../src/id.ts";
import { ModelCatalog } from "../src/models.ts";
import { Notices } from "../src/notices.ts";
import { defineTool, type AuthPlugin, type ModelRequest, type ModelResult, type Notice, type ToolPlugin } from "../src/ports.ts";
import type { Message, NewRecord, User } from "../src/records.ts";
import { ConfigError } from "../src/settings.ts";
import { Toolbox } from "../src/tools.ts";
import { Worker } from "../src/worker.ts";
import { newChannel } from "../src/channels.ts";
import { answer, cleanup, config as base, connect, model, until } from "./helpers.ts";

const [bot] = base.bots;
const config: Config = {
  ...base,
  bots: [
    { ...bot!, id: "open", name: "秘書", toolsets: ["hub"] },
    { ...bot!, id: "house", name: "家の係", area: "家", toolsets: ["hub"] },
  ],
  tools: { hub: { plugin: "hub", approval: {}, settings: {} } },
  channels: { lead: "open", work: "open" },
  notices: { url: "http://screen", through: [{ plugin: "test", settings: {} }] },
};
const alice: User = { id: "alice", name: "Alice" };
const bob: User = { id: "bob", name: "Bob" };
const hub: ToolPlugin = {
  name: "hub",
  tools: [defineTool({ name: "create_pull_request", description: "PR を作る", input: object({}), approval: "ask", summary: () => "秘密の題の PR を作る", run: async () => ({ ok: true, text: "はい" }) })],
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(t: TestContext, { pods = 1, graceMs = 0, againMs = 200 } = {}) {
  const store = await connect(t);
  const sent: { to: string; notices: readonly Notice[] }[] = [];
  const state: { refuse: string | null; run: (request: ModelRequest) => Promise<ModelResult> } = { refuse: null, run: async () => answer("答えの中身") };
  for (let pod = 0; pod < pods; pod++) {
    const notices = new Notices(store, config, [{
      name: "test",
      async send(to, notices) {
        if (state.refuse !== null) throw new Error(state.refuse);
        sent.push({ to, notices });
        return true;
      },
    }], { pollMs: 10, againMs, graceMs });
    notices.start();
    cleanup(t, () => notices.stop());
  }
  const models = model((request) => state.run(request));
  const catalog = new ModelCatalog(store, config, models);
  const worker = new Worker(store, config, models, { pollMs: 20 }, catalog, new Toolbox(config, new Map([["hub", hub]])));
  await worker.start();
  cleanup(t, () => worker.drain());
  const auth: AuthPlugin = {
    name: "test", authenticate: async (request) => [alice, bob].find(({ id }) => id === request.headers.get("x-user")) ?? null,
    challenge: () => new Response(null, { status: 401 }), handle: async () => null,
  };
  const handle = createApp({ store, config, models: catalog, allowedHosts: ["localhost"], auth });
  const api = async (user: User, path: string, input?: unknown) => {
    const headers = { "x-user": user.id, "content-type": "application/json" };
    const response = await handle(new Request(`http://localhost/api/${path}`, input === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(input) }));
    assert.ok(response.ok, `${path} ${response.status}`);
    return response.json() as any;
  };
  const say = async (user: User, text: string, { botId = "open", threadId = undefined as string | undefined } = {}) => {
    const id = threadId ?? newId();
    await api(user, threadId ? `threads/${id}/messages` : "threads", { id: newId(), text, ...(!threadId && { threadId: id, botId }) });
    return id;
  };
  const idle = (threadId: string) => until("終わる", async () => (await store.viewThreads([threadId]))[0]?.state === "idle");
  const lines = () => sent.flatMap(({ to, notices }) => notices.map(({ text, url }) => `${to} ${text} ${url.replace(/[0-9a-f-]{36}$/, "ID")}`));
  /** 送られるはずのものが送られ、ほかには送られないこと。 */
  const expect = async (...expected: string[]) => {
    await until(`知らせ ${expected.join()}`, () => sent.flatMap(({ notices }) => notices).length >= expected.length);
    await wait(80);
    assert.deepEqual(lines().toSorted(), expected.toSorted());
    sent.length = 0;
  };
  return { store, sent, state, api, say, idle, expect };
}

test("答えが出たら、指示を書いた人に 1 回だけ知らせる。答えの中身は書かない", async (t) => {
  const { say, expect } = await start(t, { pods: 3 });
  const threadId = await say(alice, "天気を調べて\n詳しく");
  await expect("alice 「天気を調べて」に、答えが出ました http://screen/chat/ID");
  await say(bob, "続き", { threadId });
  await expect("bob 「天気を調べて」に、答えが出ました http://screen/chat/ID");
});

test("許可を待ったら、許可だけを知らせる。返事の後の答えは、また知らせる", async (t) => {
  const { api, say, state, store, idle, expect } = await start(t);
  state.run = async (request) => { await request.callTool("create_pull_request", {}); return answer("許可を待っています"); };
  const threadId = await say(alice, "直して");
  await expect("alice 「直して」が、許可を待っています（create_pull_request） http://screen/chat/ID");
  await idle(threadId);
  state.run = async () => answer("作りました");
  const step = await store.waitingStep(threadId);
  await api(alice, `steps/${step!.id}/decision`, { decision: "approve" });
  await expect("alice 「直して」に、答えが出ました http://screen/chat/ID");
});

test("送る前に返事があった許可と、止めた会話は知らせない", async (t) => {
  const { api, say, state, store, idle, sent } = await start(t, { graceMs: 2_500 });
  state.run = async (request) => { await request.callTool("create_pull_request", {}); return answer("待ち"); };
  const threadId = await say(alice, "直して");
  await idle(threadId);
  const held = Promise.withResolvers<void>();
  state.run = async ({ signal }) => { signal.addEventListener("abort", () => held.resolve()); await held.promise; throw new Error("止まった"); };
  await api(alice, `steps/${(await store.waitingStep(threadId))!.id}/decision`, { decision: "reject" });
  await until("動く", async () => (await store.viewThreads([threadId]))[0]?.state === "running");
  await api(alice, `threads/${threadId}/stop`, {});
  await idle(threadId);
  await wait(2_700);
  assert.deepEqual(sent, []);
});

test("失敗、枠切れ、モデルを決められなかったことを、わけを付けずに知らせる", async (t) => {
  const { api, say, state, expect } = await start(t);
  state.run = async () => ({ kind: "failed", reason: "秘密を含むエラー", usage: null, costUsd: null });
  await say(alice, "失敗");
  await expect("alice 「失敗」が、失敗して止まりました http://screen/chat/ID");
  state.run = async () => ({ kind: "limited" });
  await say(alice, "枠切れ");
  await expect("alice 「枠切れ」が、モデルの枠切れで止まりました http://screen/chat/ID");
  state.run = async () => answer('{"llm":null,"reason":"分かりません"}');
  await api(alice, "threads", { id: newId(), threadId: newId(), botId: "open", text: "任せる", choice: { by: "ai" } });
  await expect("alice 「任せる」で、答えるモデルを選んでください http://screen/chat/ID");
});

test("区画の中の会話は、題名も、見張っているものの名前も書かない", async (t) => {
  const { store, say, state, expect, idle } = await start(t);
  const threadId = await say(alice, "秘密の機械の名前", { botId: "house" });
  await expect("alice 家の係の会話に、答えが出ました http://screen/chat/ID");
  state.run = async (request) => { await request.callTool("create_pull_request", {}); return answer("待ち"); };
  await say(alice, "続き", { threadId });
  await expect("alice 家の係の会話が、許可を待っています（create_pull_request） http://screen/chat/ID");
  await idle(threadId);
  await store.write([event(threadId, "CI がすべて通りました。")]);
  await expect("alice 家の係の会話で、見張っているものに動きがありました http://screen/chat/ID");
});

const event = (threadId: string, text: string): NewRecord => ({
  table: "messages", id: newId(), data: { threadId, role: "event", text, createdAt: Date.now(), event: { kind: "watch", id: newId(), title: "octo/app#1 題" } },
});

test("見張りの動きは、会話に残すだけのものを知らせ、Bot を始めるものは、終わってから知らせる", async (t) => {
  const { store, say, expect } = await start(t);
  const threadId = await say(alice, "PR を出して");
  await expect("alice 「PR を出して」に、答えが出ました http://screen/chat/ID");
  await store.write([event(threadId, "CI がすべて通りました（コミット 1a2b3c4）。\n2 行目")]);
  await expect("alice 見張っている「octo/app#1 題」: CI がすべて通りました（コミット 1a2b3c4）。 http://screen/chat/ID");
  const starting = event(threadId, "CI が失敗しました。") as NewRecord & { data: Message };
  await store.submit(threadId, starting.id, [starting]);
  await expect("alice 「PR を出して」に、答えが出ました http://screen/chat/ID");
});

test("チャンネルのスレッドは、報告の種類で文を変え、司令役との会話はチャンネルを開く", async (t) => {
  const { store, api, say, state, expect } = await start(t);
  const [channelId, lead] = [newId(), newId()];
  await store.create(newChannel(channelId, lead, { name: "買い物", topic: "", leadBotId: "open", workBotId: "open" }, alice));
  const begin = async (text: string) => {
    const threadId = newId();
    await api(alice, `channels/${channelId}/threads`, { id: newId(), threadId, text });
    return threadId;
  };
  await begin("計算");
  await expect("alice 「計算」が終わりました http://screen/chat/ID");
  state.run = async (request) => { await request.callTool("report", { kind: "question", summary: "秘密の質問" }); return answer("聞きました"); };
  await begin("在庫");
  await expect("alice 「在庫」から、聞きたいことがあります http://screen/chat/ID");
  state.run = async () => answer("はい");
  await say(alice, "ありがとう", { threadId: lead });
  await expect("alice 「買い物」に、答えが出ました http://screen/channel/ID");

  // 報告と許可は、チャンネルの画面を見ていれば分かる。
  await api(alice, `threads/${lead}/viewing`, { on: true });
  const watched = await begin("見ている");
  await until("終わる", async () => (await store.get("threads", watched))?.lastReport !== undefined);
  await wait(100);
  await expect();
});

test("その会話を見ている人には送らない。見るのをやめた後は送る", async (t) => {
  const { api, say, idle, expect } = await start(t);
  const threadId = await say(alice, "天気");
  await expect("alice 「天気」に、答えが出ました http://screen/chat/ID");
  await api(alice, `threads/${threadId}/viewing`, { on: true });
  await say(alice, "続き", { threadId });
  await idle(threadId);
  await expect();
  await say(bob, "続き", { threadId });
  await expect("bob 「天気」に、答えが出ました http://screen/chat/ID");
  await api(alice, `threads/${threadId}/viewing`, { on: false });
  await say(alice, "続き", { threadId });
  await expect("alice 「天気」に、答えが出ました http://screen/chat/ID");
});

test("届かなければ、わけを画面に出し、届くまで送り直す。たまった分は 1 つにまとめる", async (t) => {
  const { api, say, state, idle, sent, expect } = await start(t, { againMs: 100 });
  state.refuse = "Slack が投稿を断りました: invalid_auth";
  for (const text of ["1 つ目", "2 つ目"]) await idle(await say(alice, text));
  await until("画面に出る", async () => (await api(alice, "status")).noticeProblems.length > 0);
  assert.deepEqual((await api(alice, "status")).noticeProblems, [{ plugin: "test", reason: state.refuse }]);
  await wait(150);
  state.refuse = null;
  await until("届く", () => sent.length > 0);
  await expect("alice 「1 つ目」に、答えが出ました http://screen/chat/ID", "alice 「2 つ目」に、答えが出ました http://screen/chat/ID");
  assert.deepEqual((await api(alice, "status")).noticeProblems, []);
});

test("送る道がなければ、列にも並べない", async (t) => {
  const store = await connect(t);
  const threadId = randomUUID();
  new Notices(store, config, []).start();
  await store.write([event(threadId, "変化")]);
  assert.deepEqual(await store.takeNotices("test", 0, 10), []);
});

test("設定の notices を確かめる", () => {
  const yaml = (notices: string) => parseConfig(`
models: { m: { plugin: p, model: m, maxRunsPerDay: 1 } }
bots: [{ id: b, name: B, llm: m, systemPrompt: s }]
store: { plugin: none }
auth: { plugin: none }
${notices}`);
  assert.equal(yaml("").notices, undefined);
  assert.deepEqual(yaml("notices: { url: 'http://192.0.2.1/', through: [{ plugin: slack, to: U1 }] }").notices, { url: "http://192.0.2.1", through: [{ plugin: "slack", settings: { to: "U1" } }] });
  for (const wrong of [
    "{ through: [{ plugin: slack }] }", "{ url: 192.0.2.1, through: [{ plugin: slack }] }", "{ url: 'http://a/b', through: [{ plugin: slack }] }", "{ url: 'http://a' }",
    "{ url: 'http://a', through: [] }", "{ url: 'http://a', through: [{ plugin: slack }, { plugin: slack }] }", "{ url: 'http://a', through: [{ plugin: slack }], to: x }",
  ]) assert.throws(() => yaml(`notices: ${wrong}`), ConfigError, wrong);
});
