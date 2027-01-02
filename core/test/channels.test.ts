import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { object, string } from "zod";
import type { Config } from "../src/config.ts";
import { restoreIfEmpty, Flusher } from "../src/flusher.ts";
import { Files } from "../src/files.ts";
import { createApp } from "../src/http/app.ts";
import { changesResponse } from "../src/http/changes.ts";
import { ModelCatalog } from "../src/models.ts";
import { defineTool, type ModelRequest, type ModelResult, type ToolPlugin } from "../src/ports.ts";
import type { RedisStore } from "../src/redis/store.ts";
import { Toolbox } from "../src/tools.ts";
import type { BotView, ThreadView } from "../src/views.ts";
import { Worker, type WorkerOptions } from "../src/worker.ts";
import { answer, cleanup, config as base, connect, MemoryBackingStore, model, until } from "./helpers.ts";

const [bot] = base.bots;
const config: Config = {
  ...base,
  bots: [
    { ...bot!, id: "lead", name: "司令役", systemPrompt: "司令役です" },
    { ...bot!, id: "worker", name: "作業役", systemPrompt: "作業役です", toolsets: ["desk"] },
  ],
  tools: { desk: { plugin: "desk", approval: {}, settings: {} } },
  channels: { lead: "lead", work: "worker" },
};

const desk: ToolPlugin = {
  name: "desk",
  tools: [defineTool({ name: "send", description: "送る", input: object({ text: string() }), approval: "ask", run: async () => ({ ok: true, text: "送った" }) })],
};

type Run = (request: ModelRequest) => Promise<ModelResult>;

/** 司令役と作業役を、別々の関数で動かす。 */
async function start(t: TestContext, store: RedisStore, lead: Run, work: Run, { config: used = config, ...options }: Partial<WorkerOptions> & { config?: Config } = {}) {
  const requests = { lead: [] as ModelRequest[], work: [] as ModelRequest[] };
  const worker = new Worker(store, used, model((request) => {
    const role = request.systemPrompt.startsWith("司令役") ? "lead" : "work";
    requests[role].push(request);
    return (role === "lead" ? lead : work)(request);
  }), { pollMs: 20, ...options }, undefined, new Toolbox(used, new Map([["desk", desk]])));
  await worker.start();
  cleanup(t, () => worker.drain());
  return requests;
}

function client(store: RedisStore, used = config) {
  const handle = createApp({ store, config: used, models: new ModelCatalog(store, used, new Map()), allowedHosts: ["localhost"], auth: null });
  return async (path: string, input?: unknown) => {
    const response = await handle(new Request(`http://localhost/api/${path}`, input === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }));
    return { status: response.status, body: await response.json() as any };
  };
}

async function open(store: RedisStore, topic = "", used = config) {
  const api = client(store, used);
  const { body: channel } = await api("channels", { id: randomUUID(), leadThreadId: randomUUID(), name: "家", topic });
  const say = (text: string, thread = channel.leadThreadId) => api(`threads/${thread}/messages`, { id: randomUUID(), text });
  const log = async (thread = channel.leadThreadId) => (await store.listMessages(thread)).map(({ data }) => `${data.role}:${data.text}`);
  const threads = async () => (await store.channelThreads(channel.id, 50)).map(({ id, data, state }) => ({ id, ...data, state }));
  const quiet = () => until("全部の会話が止まる", async () =>
    (await store.viewThreads(await store.recentThreadIds(50))).every(({ state }: ThreadView) => state === "idle"));
  return { api, channel, say, log, threads, quiet };
}

test("司令役が起こしたスレッドに利用者の言葉がそのまま渡り、報告は司令役のモデルを呼ばずにチャンネルに出る", async (t) => {
  const store = await connect(t);
  const { say, log, threads, quiet } = await open(store, "家のことを決める");
  const requests = await start(t, store,
    async ({ prompt, callTool }) => {
      if (!prompt.includes("直して")) return answer("どうも");
      return answer((await callTool("start_thread", { title: "蛇口", note: "台所のほう" })).text);
    },
    async ({ callTool }) => {
      await callTool("report", { kind: "done", summary: "直しました。" });
      return answer("長い説明");
    });
  await say("蛇口を直して");
  await until("報告", async () => (await log()).length === 3);
  await quiet();

  const [thread] = await threads();
  assert.equal(thread?.title, "蛇口");
  assert.equal(thread?.role, "work");
  assert.equal(thread?.lastReport?.summary, "直しました。");
  assert.deepEqual(await log(thread!.id), ["user:蛇口を直して", "lead:台所のほう", "bot:長い説明"]);
  assert.match((await log())[1]!, /^bot:スレッド「蛇口」を起こしました/);
  assert.equal((await log())[2], "report:直しました。");
  assert.equal(requests.work[0]?.prompt, "蛇口を直して\n\n司令役から:\n台所のほう");
  for (const { systemPrompt } of [requests.lead[0]!, requests.work[0]!]) assert.match(systemPrompt, /チャンネル「家」[^]*家のことを決める/);
  assert.equal(requests.lead.length, 1);

  // 報告は、次に司令役が答える回に 1 度だけ添える。
  await say("ありがとう");
  await quiet();
  assert.match(requests.lead[1]!.prompt, /蛇口[^]*終わった[^]*直しました。[^]*ありがとう$/);
  assert.match(requests.lead[1]!.systemPrompt, /「蛇口」 止まっている。前の報告は「終わった」/);
  await say("またね");
  await quiet();
  assert.equal(requests.lead[2]!.prompt, "またね");
  assert.equal(requests.lead.length, 3);
});

test("続きの作業があると頼まれていたときだけ、終わった後に司令役を呼ぶ", async (t) => {
  const store = await connect(t);
  const { say, log, quiet } = await open(store);
  const requests = await start(t, store,
    async ({ prompt, callTool }) => {
      if (prompt.includes("の報告")) return answer("次を始めます");
      await callTool("start_thread", { title: "調べる", callMe: true });
      return answer("任せました");
    },
    async () => answer("分かりました"));
  await say("調べてから決めて");
  await until("続き", async () => (await log()).includes("bot:次を始めます"));
  await quiet();
  assert.equal(requests.lead.length, 2);
  assert.match(requests.lead[1]!.prompt, /^スレッド「調べる」（.{6}）の報告（終わった）: 分かりました$/);
});

test("スレッドが席を全部使っていても、司令役は答える", async (t) => {
  const store = await connect(t);
  const { say, log, threads, quiet } = await open(store);
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let working = 0;
  let most = 0;
  await start(t, store,
    async ({ prompt, callTool }) => {
      if (prompt === "元気？") return answer("元気です");
      for (const title of ["一", "二", "三"]) await callTool("start_thread", { title });
      return answer("任せました");
    },
    async () => {
      most = Math.max(most, ++working);
      await gate;
      working--;
      return answer("済み");
    });
  await say("三つやって");
  await until("2 つが動く", async () => working === 2 && (await threads()).length === 3);
  await say("元気？");
  await until("司令役の答え", async () => (await log()).includes("bot:元気です"));
  assert.equal(working, 2);
  release();
  await quiet();
  assert.equal(most, 2);
  assert.equal((await log()).filter((line) => line === "report:済み").length, 3);
});

test("全部の Pod で同時に進めるスレッドの数を、設定の数までにする", async (t) => {
  const store = await connect(t);
  const { api, channel } = await open(store);
  for (const text of ["一", "二", "三"]) await api(`channels/${channel.id}/threads`, { threadId: randomUUID(), id: randomUUID(), text });
  const claim = (max?: number) => store.claim(randomUUID(), 60_000, true, max);
  assert.equal((await claim(2))?.queue, "work");
  const second = await claim(2);
  assert.equal(await claim(2), null);
  // 利用者に答える会話は、数に入れない。
  await api(`threads/${channel.leadThreadId}/messages`, { id: randomUUID(), text: "どう？" });
  assert.equal((await claim(2))?.queue, "front");
  await store.finish(second!, []);
  assert.equal((await claim(2))?.queue, "work");
});

test("司令役は、スレッドに続きを渡し、読み、止められる。ほかのチャンネルのスレッドには触れない", async (t) => {
  const store = await connect(t);
  const { say, log, threads, quiet } = await open(store);
  const other = await open(store);
  const results: string[] = [];
  let target = "";
  await start(t, store,
    async ({ prompt, callTool }) => {
      const call = async (name: string, input: object) => results.push((await callTool(name, input)).text);
      if (prompt.endsWith("始めて")) await call("start_thread", { title: "仕事" });
      if (prompt.endsWith("続けて")) await call("send_to_thread", { thread: target, earlier: 1 });
      if (prompt.endsWith("読んで")) await call("read_thread", { thread: target });
      if (prompt.endsWith("止めて")) await call("stop_thread", { thread: target });
      return answer("はい");
    },
    async ({ prompt, signal }) => {
      if (!prompt.includes("続けて")) return answer("一回目");
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("止めた")), { once: true }));
    });
  await say("始めて");
  await until("一回目", async () => (await log()).includes("report:一回目"));
  await quiet();
  const [thread] = await threads();
  target = thread!.id.slice(-6);

  await say("読んで");
  await quiet();
  assert.equal(results[1], "利用者:\n始めて\n\nスレッド:\n一回目");
  await say("続けて");
  await until("続きが動く", async () => (await threads())[0]?.state === "running");
  assert.deepEqual((await log(thread!.id)).slice(2), ["user:読んで", "user:続けて"]);
  await say("止めて");
  await quiet();
  assert.equal(results[3], "スレッド「仕事」を止めました。");
  assert.deepEqual((await log(thread!.id)).slice(4), ["notice:停止しました。"]);
  // 利用者が止めたことは、もう知っているので報告しない。
  assert.equal((await log()).filter((line) => line.startsWith("report:")).length, 1);

  await other.say("読んで");
  await quiet();
  assert.match(results[4]!, /に当たるスレッドがありません/);
});

test("許可を待っている間は報告せず、許可されて終わってから報告する。進められなかったことも報告する", async (t) => {
  const store = await connect(t);
  const { api, channel, log, threads, quiet } = await open(store);
  const requests = await start(t, store, async () => answer("はい"), async ({ prompt, callTool }) => {
    if (prompt.includes("壊れる")) return { kind: "failed", reason: "壊れた", usage: null, costUsd: null };
    return answer(prompt.includes("許可し") ? "送り終えた" : (await callTool("send", { text: "手紙" })).text);
  });
  // 司令役を呼ばずに、利用者が直接スレッドを始める。
  const begin = (text: string) => api(`channels/${channel.id}/threads`, { threadId: randomUUID(), id: randomUUID(), text });
  assert.equal((await begin("送って")).status, 201);
  await until("許可待ち", async () => (await threads()).some((thread) => thread.role === "work") && (await store.viewThreads([(await threads())[0]!.id]))[0]!.waitingUntil !== null);
  await quiet();
  assert.deepEqual(await log(), []);
  const [step] = await store.listSteps((await threads())[0]!.id);
  // 画面が会話を開かなくても返事ができるように、いまの全体に入れて流す。
  const reader = (await changesResponse(store, null, AbortSignal.timeout(5_000))).body!.pipeThrough(new TextDecoderStream()).getReader();
  let heard = "";
  while (!heard.includes("event: snapshot")) heard += (await reader.read()).value;
  await reader.cancel();
  assert.deepEqual(JSON.parse(heard.match(/event: snapshot\nid: .*\ndata: (.*)/)![1]!).waiting, [step]);
  await api(`steps/${step!.id}/decision`, { decision: "approve" });
  await until("報告", async () => (await log()).length === 1);
  assert.deepEqual(await log(), ["report:送り終えた"]);
  await begin("壊れる");
  await until("報告", async () => (await log()).length === 2);
  assert.match((await log())[1]!, /^report:fake の呼び出しに失敗しました: 壊れた/);
  assert.equal(requests.lead.length, 0);

  // 利用者がスレッドで続けて話しても、チャンネルには何度も出さない。
  const [thread] = (await threads()).filter(({ title }) => title === "送って");
  await api(`threads/${thread!.id}/messages`, { id: randomUUID(), text: "ところで 許可しないとどうなる？" });
  await until("答え", async () => (await log(thread!.id)).length === 6);
  await quiet();
  assert.equal((await log()).length, 2);
});

test("司令役が答えに失敗したら、添えた報告を次の回にもう一度添える", async (t) => {
  const store = await connect(t);
  const { api, channel, say, log, quiet } = await open(store);
  let fail = true;
  const requests = await start(t, store,
    async () => (fail ? { kind: "failed", reason: "だめ", usage: null, costUsd: null } : answer("はい")), async () => answer("できた"));
  await api(`channels/${channel.id}/threads`, { threadId: randomUUID(), id: randomUUID(), text: "作って" });
  await until("報告", async () => (await log()).length === 1);
  await say("どう？");
  await quiet();
  fail = false;
  await say("もう一度");
  await quiet();
  assert.match(requests.lead[1]!.prompt, /の報告（終わった）: できた/);
});

test("チャンネルを作り直しても 1 つだけ。名前と決まりを変えられる。知らない Bot は断る", async (t) => {
  const store = await connect(t);
  const api = client(store);
  const input = { id: randomUUID(), leadThreadId: randomUUID(), name: " 家 ", topic: "決まり" };
  const first = await api("channels", input);
  assert.equal(first.status, 201);
  assert.deepEqual([first.body.name, first.body.leadBotId, first.body.workBotId], ["家", "lead", "worker"]);
  assert.deepEqual(await api("channels", input), first);
  assert.equal((await api("channels", { ...input, id: randomUUID() })).status, 409);
  assert.equal((await api("channels", { ...input, id: randomUUID(), leadThreadId: randomUUID(), workBotId: "nobody" })).status, 400);
  assert.equal((await api("channels", { ...input, id: randomUUID(), leadThreadId: randomUUID(), name: "" })).status, 400);
  assert.equal((await api(`channels/${input.id}`, { topic: "新しい決まり", leadBotId: "worker" })).body.leadBotId, "lead");
  assert.deepEqual((await store.listChannels()).map(({ name, topic }) => [name, topic]), [["家", "新しい決まり"]]);
  assert.equal((await api(`channels/${randomUUID()}`, { name: "x" })).status, 404);
  assert.deepEqual((await api("bots")).body.map(({ id, usualFor }: BotView) => [id, usualFor]), [["lead", ["lead"]], ["worker", ["work"]]]);
});

test("本体から読み戻した後も、スレッドは作業の列に並ぶ", async (t) => {
  const store = await connect(t);
  const { api, channel } = await open(store);
  const threadId = randomUUID();
  await api(`channels/${channel.id}/threads`, { threadId, id: randomUUID(), text: "作って" });
  const backing = new MemoryBackingStore();
  await new Flusher(store, backing).flush();
  const after = await connect(t);
  await restoreIfEmpty(after, backing);
  assert.deepEqual((await after.listChannels()).map(({ id }) => id), [channel.id]);
  await client(after)(`threads/${threadId}/messages`, { id: randomUUID(), text: "続けて" });
  assert.equal(await after.claim(randomUUID(), 1000, false), null);
  assert.equal((await after.claim(randomUUID(), 1000))?.queue, "work");
});

test("区画の中のスレッドの中身は、画面には出て、共通の司令役のモデルには渡らない", async (t) => {
  const store = await connect(t);
  const secret = { ...config, bots: config.bots.map((bot) => (bot.id === "worker" ? { ...bot, area: "家" } : bot)) };
  const { say, log, quiet } = await open(store, "", secret);
  const requests = await start(t, store,
    async ({ prompt, callTool }) => {
      if (prompt.includes("読んで")) return answer((await callTool("read_thread", { thread: /（(.{6})）の報告/.exec(prompt)![1]! })).text);
      await callTool("start_thread", { title: "棚" });
      return answer("任せました");
    },
    async ({ callTool }) => {
      await callTool("report", { kind: "done", summary: "暗号は 1234 です。" });
      return answer("くわしくは 1234");
    }, { config: secret });
  await say("棚を見て");
  await until("報告", async () => (await log()).includes("report:暗号は 1234 です。"));
  await quiet();
  await say("中身を読んで");
  await quiet();
  assert.match(requests.lead[1]!.prompt, /「棚」[^]*（終わった）: （別の区画の作業なので/);
  assert.match((await log()).at(-1)!, /別の区画の作業なので、中身を読めません/);
  assert.doesNotMatch(JSON.stringify(requests.lead), /1234/);
});

test("チャンネルで付けたファイルは、起こしたスレッドに渡り、スレッドが作ったファイルは、報告と一緒にチャンネルに出る。別の区画のものは、司令役に渡さない", async (t) => {
  for (const area of [undefined, "家"]) {
    const store = await connect(t);
    const used = { ...config, bots: config.bots.map((bot) => (bot.id === "worker" && area ? { ...bot, area } : bot)) };
    const { api, channel, say, log, threads, quiet } = await open(store, "", used);
    const read: string[] = [];
    await start(t, store,
      async ({ prompt, callTool }) => {
        if (prompt.includes("結果は")) return answer((await callTool("read_attachment", { name: "結果.csv" })).text);
        await callTool("start_thread", { title: "集計" });
        return answer("任せました");
      },
      async ({ callTool }) => {
        read.push((await callTool("read_attachment", { name: "元.csv" })).text);
        await callTool("share_file", { name: "結果.csv", content: "合計,3" });
        await callTool("report", { kind: "done", summary: "集計しました。" });
        return answer("できました");
      }, { config: used });
    const files = new Files(store);
    const { id } = await files.add(randomUUID(), "元.csv", "", Buffer.from("1,2"));
    await api(`threads/${channel.leadThreadId}/messages`, { id: randomUUID(), text: "集計して", files: [id] });
    await until("報告", async () => (await log()).includes("report:集計しました。"));
    await quiet();
    assert.match(read[0]!, /\n1,2$/);
    const [thread] = await threads();
    const shared = (await store.listMessages(thread!.id)).at(-1)!.data.files!;
    assert.deepEqual((await store.listMessages(channel.leadThreadId)).find(({ data }) => data.report)?.data.files, shared);
    assert.equal(shared[0]?.name, "結果.csv");
    await say("結果は?");
    await quiet();
    assert.match((await log()).at(-1)!, area ? /結果\.csv というファイルは付いていません/ : /合計,3$/);
  }
});

test("区画の中の司令役は、外の Bot にスレッドを任せられない", async (t) => {
  const store = await connect(t);
  const secret = { ...config, bots: config.bots.map((bot) => (bot.id === "lead" ? { ...bot, area: "家" } : bot)) };
  const refused = await client(store, secret)("channels", { id: randomUUID(), leadThreadId: randomUUID(), name: "家", topic: "" });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /別の区画の「作業役」には渡せません/);

  // 設定を変える前に作ったチャンネルでも、渡さない。
  const { say, log, threads, quiet } = await open(store);
  await start(t, store, async ({ callTool }) => answer((await callTool("start_thread", { title: "外へ" })).text), async () => answer("した"), { config: secret });
  await say("外に出して");
  await quiet();
  assert.match((await log()).at(-1)!, /別の区画なので/);
  assert.deepEqual(await threads(), []);
});
