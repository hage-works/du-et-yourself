import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { object, string } from "zod";
import type { Config } from "../src/config.ts";
import { createApp } from "../src/http/app.ts";
import { ModelCatalog } from "../src/models.ts";
import { defineTool, type ModelRequest, type ModelResult, type ToolOutput, type ToolPlugin } from "../src/ports.ts";
import type { RedisStore } from "../src/redis/store.ts";
import { ConfigError } from "../src/settings.ts";
import { clip, Toolbox } from "../src/tools.ts";
import type { StepView, ThreadDetail } from "../src/views.ts";
import { Worker, type WorkerOptions } from "../src/worker.ts";
import { answer, cleanup, config as base, connect, model, say, stateOf, texts, until } from "./helpers.ts";

const config: Config = {
  ...base,
  tools: { desk: { plugin: "desk", approval: {}, settings: {} } },
  bots: [{ ...base.bots[0]!, toolsets: ["desk"], maxSteps: 5 }],
};

type Handler = (text: string, signal: AbortSignal) => Promise<ToolOutput>;

/** look は尋ねずに動き、send は許可が要る道具。 */
function desk(send: Handler = async (text) => ({ ok: true, text: `送った: ${text}` }), look: Handler = async (text) => ({ ok: true, text: `見た: ${text}` })): ToolPlugin {
  const input = object({ text: string() });
  return {
    name: "desk",
    guide: "机の使い方",
    tools: [
      defineTool({ name: "look", description: "見る", input, approval: "run", run: ({ text }, { signal }) => look(text, signal) }),
      defineTool({
        name: "send", description: "送る", input, approval: "ask",
        summary: ({ text }) => `${text}を送る`,
        refuse: ({ text }) => (text === "だめ" ? "それは送れません" : null),
        run: ({ text }, { signal }) => send(text, signal),
      }),
    ],
  };
}

async function start(
  t: TestContext, store: RedisStore, run: (request: ModelRequest) => Promise<ModelResult>, plugin = desk(), options: Partial<WorkerOptions> = {}, conf = config,
) {
  const plugins = model(run);
  const worker = new Worker(store, conf, plugins, { pollMs: 20, ...options }, undefined, new Toolbox(conf, new Map([["desk", plugin]])));
  await worker.start();
  cleanup(t, () => worker.drain());
  return worker;
}

function client(store: RedisStore) {
  const handle = createApp({ store, config, models: new ModelCatalog(store, config, new Map()), allowedHosts: ["localhost"], auth: null });
  return async (path: string, input?: unknown) => {
    const response = await handle(new Request(`http://localhost/api/${path}`, input === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }));
    return { status: response.status, body: await response.json() as any };
  };
}

const idle = (store: RedisStore, thread: string) => async () => (await stateOf(store, thread)) === "idle";
const states = async (store: RedisStore, thread: string) => (await store.listSteps(thread)).map((step) => `${step.tool}:${step.state}`);

/** send を呼んで許可を待ち、次に呼ばれたら、渡された文をそのまま答える。 */
function asker(prompts: string[] = []) {
  return async ({ prompt, callTool }: ModelRequest) => {
    prompts.push(prompt);
    if (prompts.length > 1) return answer(`続き: ${prompt}`);
    return answer((await callTool("send", { text: "手紙" })).text);
  };
}

test("モデルが呼んだ道具を動かし、結果を返し、使ったことを記録に残す", async (t) => {
  const store = await connect(t);
  const outputs: ToolOutput[] = [];
  let seen: ModelRequest | undefined;
  await start(t, store, async (request) => {
    seen = request;
    // 同時に呼んでも、1 つずつ順に動く。
    outputs.push(...(await Promise.all([request.callTool("look", { text: "a" }), request.callTool("look", { text: "b" })])));
    outputs.push(await request.callTool("look", { txt: 1 }), await request.callTool("rm", {}));
    return answer("終わり");
  }, desk(undefined, async (text) => ({ ok: text === "a", text: text.repeat(30_000) })));
  const thread = await say(store, "x");
  await until("答え", idle(store, thread));

  assert.deepEqual(seen?.functions.map((spec) => spec.name), ["remember", "recall", "forget", "schedule_add", "schedule_list", "schedule_cancel", "read_attachment", "share_file", "look", "send"]);
  assert.match(seen?.systemPrompt ?? "", /^test\n\n道具の使い方[^]*机の使い方\n\n予定の扱い:[^]*\n\n覚えておくことの扱い/);
  const [a, b, wrong, unknown] = outputs;
  assert.ok(a?.ok && a.text.length === 12_000 && /文字を省略/.test(a.text));
  assert.equal(b?.ok, false);
  assert.match(wrong?.text ?? "", /正しくない[^]*- text:/);
  assert.match(unknown?.text ?? "", /rm という道具はありません/);
  assert.deepEqual(await states(store, thread), ["look:done", "look:failed"]);
  const api = client(store);
  const { body } = await api(`threads/${thread}`) as { body: ThreadDetail };
  const [step] = body.steps as [StepView];
  assert.equal(step.input, '{"text":"a"}');
  assert.equal(step.output?.length, 1_000);
  assert.equal((await api(`steps/${step.id}/output`)).body.output.length, 20_000);
});

test("許可の要る道具は動かさずに答えを終え、許可されたら 1 回だけ動かして続ける", async (t) => {
  const store = await connect(t);
  const sent: string[] = [];
  const prompts: string[] = [];
  const plugin = desk(async (text) => { sent.push(text); return { ok: true, text: "番号 7" }; });
  await start(t, store, asker(prompts), plugin);
  await start(t, store, asker(prompts), plugin);
  const api = client(store);
  const thread = await say(store, "送って");
  await until("許可待ち", idle(store, thread));
  assert.deepEqual(sent, []);
  assert.match((await texts(store, thread, "bot"))[0] ?? "", /手紙を送る.*許可が要る/);

  const detail = (await api(`threads/${thread}`)).body as ThreadDetail;
  const [step] = detail.steps as [StepView];
  assert.equal(step.state, "waiting");
  assert.equal(step.approval?.summary, "手紙を送る");
  assert.equal(detail.thread.waitingUntil, step.approval?.expiresAt);

  const presses = await Promise.all([1, 2, 3].map(() => api(`steps/${step.id}/decision`, { decision: "approve" })));
  assert.deepEqual(presses.map((press) => press.status).toSorted(), [202, 409, 409]);
  await until("続きの答え", async () => (await texts(store, thread, "bot")).length === 2);
  assert.deepEqual(sent, ["手紙"]);
  assert.match(prompts[1] ?? "", /許可し、行いました。結果:\n番号 7/);
  assert.deepEqual(await states(store, thread), ["send:done"]);
  assert.deepEqual(await texts(store, thread, "decision"), ["許可しました: 手紙を送る"]);
  assert.equal((await store.viewThreads([thread]))[0]?.waitingUntil, null);
});

test("断られたら動かさず、断られたことをモデルに伝える", async (t) => {
  const store = await connect(t);
  const sent: string[] = [];
  const prompts: string[] = [];
  await start(t, store, asker(prompts), desk(async (text) => { sent.push(text); return { ok: true, text: "" }; }));
  const api = client(store);
  const thread = await say(store, "送って");
  await until("許可待ち", idle(store, thread));
  const [step] = await store.listSteps(thread) as [StepView];
  assert.equal((await api(`steps/${step.id}/decision`, { decision: "なに" })).status, 400);
  assert.equal((await api(`steps/${step.id}/decision`, { decision: "reject" })).status, 202);
  await until("返事", async () => (await texts(store, thread, "bot")).length === 2);
  assert.match(prompts[1] ?? "", /断りました/);
  assert.deepEqual(sent, []);
  assert.deepEqual(await states(store, thread), ["send:rejected"]);
  assert.equal((await api(`steps/${step.id}/decision`, { decision: "approve" })).status, 409);
});

test("許可を待つ間は、ほかの道具も動かさない。伝えても呼び続けるモデルは止め、許可は残す", async (t) => {
  const store = await connect(t);
  const looked: string[] = [];
  await start(t, store, async ({ callTool, signal }) => {
    await callTool("send", { text: "手紙" });
    for (;;) {
      signal.throwIfAborted();
      await callTool("look", { text: `${Math.random()}` });
    }
  }, desk(undefined, async (text) => { looked.push(text); return { ok: true, text }; }));
  const thread = await say(store, "x");
  await until("終わり", idle(store, thread));
  assert.deepEqual(looked, []);
  assert.deepEqual(await texts(store, thread, "bot"), ["「手紙を送る」の許可を待っています。"]);
  assert.deepEqual(await states(store, thread), ["send:waiting"]);
});

test("断ると分かっている頼みは、許可を尋ねずに断る。同じ呼び出しの繰り返しと、回数の上限も断る", async (t) => {
  const store = await connect(t);
  const outputs: string[] = [];
  await start(t, store, async ({ callTool }) => {
    outputs.push((await callTool("send", { text: "だめ" })).text);
    for (let i = 0; i < 4; i++) outputs.push((await callTool("look", { text: "a" })).text);
    outputs.push((await callTool("look", { text: "b" })).text);
    return answer("ok");
  });
  const thread = await say(store, "x");
  await until("終わり", idle(store, thread));
  assert.equal(outputs[0], "それは送れません");
  assert.deepEqual(outputs.slice(1, 4), ["見た: a", "見た: a", "見た: a"]);
  assert.match(outputs[4] ?? "", /続けて呼んでいる/);
  assert.match(outputs[5] ?? "", /回数（5 回）に達しました/);
  assert.equal((await store.listSteps(thread)).length, 3);
});

test("新しく許可を尋ねたら、前の許可は取り下げる", async (t) => {
  const store = await connect(t);
  let count = 0;
  await start(t, store, async ({ callTool }) => answer((await callTool("send", { text: `${++count} 通目` })).text));
  const api = client(store);
  const thread = await say(store, "x");
  await until("1 つ目", idle(store, thread));
  await say(store, "やっぱり直して", thread);
  await until("2 つ目", async () => (await texts(store, thread, "bot")).length === 2);
  const [first, second] = await store.listSteps(thread) as [StepView, StepView];
  assert.deepEqual([first.state, second.state], ["withdrawn", "waiting"]);
  assert.equal((await api(`steps/${first.id}/decision`, { decision: "approve" })).status, 409);
  assert.equal((await store.viewThreads([thread]))[0]?.waitingUntil, second.approval?.expiresAt);
});

test("許可された作業の途中で Pod が落ちたら、もう一度は動かさず、分からないと伝える", async (t) => {
  const store = await connect(t);
  const prompts: string[] = [];
  let sends = 0;
  const first = await start(t, store, asker(prompts));
  const thread = await say(store, "送って");
  await until("許可待ち", idle(store, thread));
  await first.drain();
  const [step] = await store.listSteps(thread) as [StepView];
  assert.equal((await client(store)(`steps/${step.id}/decision`, { decision: "approve" })).status, 202);

  // 動かし始めたと記録した後に落ちた Pod の代わり。
  const claim = (await store.claim(randomUUID(), 1))!;
  const { id, approval: _approval, ...record } = step;
  await store.writeAs(claim, [{ table: "task_steps", id, data: { ...record, state: "running" } }]);
  await start(t, store, asker(prompts), desk(async () => { sends++; return { ok: true, text: "" }; }));
  await until("続き", async () => (await texts(store, thread, "bot")).length === 2);
  assert.equal(sends, 0);
  assert.deepEqual(await states(store, thread), ["send:unknown"]);
  assert.match(prompts[1] ?? "", /行われたかどうか分かりません/);
});

test("許可された道具が例外で終わったら、行われたか分からないと記録する", async (t) => {
  const store = await connect(t);
  const prompts: string[] = [];
  await start(t, store, asker(prompts), desk(async () => { throw new Error("途切れました"); }));
  const thread = await say(store, "送って");
  await until("許可待ち", idle(store, thread));
  const [step] = await store.listSteps(thread) as [StepView];
  await client(store)(`steps/${step.id}/decision`, { decision: "approve" });
  await until("続き", async () => (await texts(store, thread, "bot")).length === 2);
  assert.deepEqual(await states(store, thread), ["send:unknown"]);
  assert.match(prompts[1] ?? "", /途切れました/);
});

test("期限を過ぎた許可は受け付けない", async (t) => {
  const store = await connect(t);
  const worker = await start(t, store, asker());
  const thread = await say(store, "送って");
  await until("許可待ち", idle(store, thread));
  await worker.drain();
  const [step] = await store.listSteps(thread) as [StepView];
  await store.write([{ table: "approvals", id: step.id, data: { ...step.approval!, expiresAt: Date.now() - 1 } }]);
  const late = await client(store)(`steps/${step.id}/decision`, { decision: "approve" });
  assert.equal(late.status, 409);
  assert.match(late.body.error, /期限/);
});

test("許可した直後に停止したら、許可されたことも行わない", async (t) => {
  const store = await connect(t);
  const worker = await start(t, store, asker());
  const thread = await say(store, "送って");
  await until("許可待ち", idle(store, thread));
  await worker.drain();
  const api = client(store);
  const [step] = await store.listSteps(thread) as [StepView];
  await api(`steps/${step.id}/decision`, { decision: "approve" });
  await api(`threads/${thread}/stop`, {});
  let sends = 0;
  await start(t, store, asker(), desk(async () => { sends++; return { ok: true, text: "" }; }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sends, 0);
  assert.deepEqual(await states(store, thread), ["send:stopped"]);
});

test("道具を動かしている間に停止したら、道具を止める", async (t) => {
  const store = await connect(t);
  let looking = false;
  await start(t, store, async ({ callTool }) => answer((await callTool("look", { text: "a" })).text), desk(undefined, (_text, signal) => {
    looking = true;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("止まった"))));
  }));
  const thread = await say(store, "x");
  await until("道具が動く", () => looking);
  await client(store)(`threads/${thread}/stop`, {});
  await until("停止", idle(store, thread));
  assert.deepEqual(await states(store, thread), ["look:stopped"]);
});

test("道具を使う途中で Pod が落ちたら、やり直すモデルに、途中だったことと使った道具を伝える", async (t) => {
  const store = await connect(t);
  const thread = await say(store, "直して");
  const claim = (await store.claim(randomUUID(), 1))!;
  await store.writeAs(claim, [{
    table: "task_steps", id: randomUUID(), data: { threadId: thread, taskId: claim.taskId, tool: "look", input: "{}", state: "running", startedAt: Date.now() },
  }]);
  let prompt = "";
  await start(t, store, async (request) => { prompt = request.prompt; return answer("ok"); });
  await until("答え", idle(store, thread));
  assert.match(prompt, /途中で止まった[^]*使った道具[^]*"look"[^]*直して$/);
  assert.deepEqual(await states(store, thread), ["look:unknown"]);
});

test("続きの記録が消えていたら、保存済みの会話から頼み直す", async (t) => {
  const store = await connect(t);
  const requests: ModelRequest[] = [];
  await start(t, store, async (request) => {
    requests.push(request);
    return request.resume ? { kind: "forgotten" } : answer(`答え${requests.length}`);
  });
  const thread = await say(store, "1 つ目");
  await until("答え", idle(store, thread));
  await say(store, "2 つ目", thread);
  await until("答え", async () => (await texts(store, thread, "bot")).length === 2);
  assert.deepEqual(requests.map((request) => request.resume !== undefined), [false, true, false]);
  assert.match(requests[2]?.prompt ?? "", /これまでの会話[^]*2 つ目$/);
});

test("設定で、許可の要り方を道具ごとに変えられる。知らない道具の名前は断る", async (t) => {
  const store = await connect(t);
  const conf = (approval: Config["tools"][string]["approval"]): Config => ({ ...config, tools: { desk: { plugin: "desk", approval, settings: {} } } });
  const outputs: string[] = [];
  await start(t, store, async ({ callTool, functions }) => {
    outputs.push(functions.map((spec) => spec.name).join(), (await callTool("send", { text: "手紙" })).text);
    return answer("ok");
  }, desk(), {}, conf({ look: "off", send: "run" }));
  const thread = await say(store, "x");
  await until("答え", idle(store, thread));
  assert.deepEqual(outputs, ["remember,recall,forget,schedule_add,schedule_list,schedule_cancel,read_attachment,share_file,send", "送った: 手紙"]);
  assert.throws(() => new Toolbox(conf({ throw: "run" }), new Map([["desk", desk()]])), ConfigError);
  assert.throws(() => new Toolbox(config, new Map()), ConfigError);
});

test("長い結果は、初めと終わりを残す", () => {
  assert.equal(clip("短い", 100), "短い");
  const text = clip(`初め${"x".repeat(5_000)}終わり`, 200);
  assert.ok(text.length === 200 && text.startsWith("初め") && text.endsWith("終わり"));
});

test("答えている途中に届いた指示は、道具の結果と一緒にモデルに渡す。次の回では繰り返さない", async (t) => {
  const store = await connect(t);
  const prompts: string[] = [];
  const heard: (string | undefined)[] = [];
  let thread = "";
  await start(t, store, async ({ prompt, callTool, incoming }) => {
    prompts.push(prompt);
    await callTool("look", { text: "一" });
    heard.push((await incoming!())?.text);
    await say(store, "やっぱり赤で", thread);
    await callTool("look", { text: "二" });
    heard.push((await incoming!())?.text, (await incoming!())?.text);
    return answer("塗った");
  });
  thread = await say(store, "塗って");
  await until("終了", async () => (await texts(store, thread, "bot")).length === 1);
  await until("終了", idle(store, thread));
  assert.deepEqual(prompts, ["塗って"]);
  assert.deepEqual([heard[0], heard[2]], [undefined, undefined]);
  assert.match(heard[1]!, /途中で[^]*やっぱり赤で$/);
});

test("途中で受け取った指示は、Pod が落ちても、引き取った Pod がもう一度渡す。許可への返事は途中で受け取らない", async (t) => {
  const store = await connect(t);
  const thread = await say(store, "A");
  const first = (await store.claim(randomUUID(), 1))!;
  await say(store, "B", thread);
  assert.deepEqual((await store.takeIncoming(first)).map(({ text }) => text), ["B"]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = (await store.claim(randomUUID(), 60_000))!;
  assert.equal(second.attempt, 2);
  assert.equal(second.messageIds.length, 2);
  await assert.rejects(async () => { await say(store, "C", thread); await store.takeIncoming(first); });
  const id = randomUUID();
  await store.submit(thread, id, [{ table: "messages", id, data: { threadId: thread, role: "decision", text: "許可しました", stepId: randomUUID(), createdAt: Date.now() } }]);
  assert.deepEqual(await store.takeIncoming(second), []);
});

test("道具の後片付けは、答えを書く前に 1 回だけ行い、伝えることがあれば答えに添える。裏で続けることは、止めるときに終える", async (t) => {
  const store = await connect(t);
  const events: string[] = [];
  const plugin: ToolPlugin = {
    ...desk(),
    async settle(threadId) {
      events.push(`片付け ${(await store.viewThreads([threadId]))[0]!.state}`);
      if (events.length === 2) throw new Error("だめ");
      return events.length === 1 ? "（残せない変更があります）" : null;
    },
    start: () => { events.push("始め"); return async () => void events.push("終わり"); },
  };
  const worker = await start(t, store, async () => answer("はい"), plugin);
  assert.deepEqual(events.splice(0), ["始め"]);
  const thread = await say(store, "A");
  await until("答え", async () => (await stateOf(store, thread)) === "idle");
  // 片付けに失敗しても、答えは届く。
  await say(store, "B", thread);
  await until("答え", async () => (await texts(store, thread, "bot")).length === 2);
  assert.deepEqual(await texts(store, thread, "bot"), ["はい\n\n（残せない変更があります）", "はい"]);
  await worker.drain();
  assert.deepEqual(events, ["片付け running", "片付け running", "終わり"]);
});

test("提供元が同じ働きの道具を備えたモデルには、代わりの道具を渡さない", async (t) => {
  const conf: Config = {
    ...config,
    tools: { ...config.tools, finder: { plugin: "finder", approval: {}, settings: {} } },
    bots: [{ ...config.bots[0]!, tools: ["web"], toolsets: ["desk", "finder"] }],
  };
  const finder: ToolPlugin = {
    name: "finder", standsInFor: "web", guide: "探し方",
    tools: [defineTool({
      name: "find", description: "探す", input: object({}), approval: "run",
      run: async (_, { instructions }) => ({ ok: true, text: (await instructions()).join("/") }),
    })],
  };
  const toolbox = new Toolbox(conf, new Map([["desk", desk()], ["finder", finder]]));
  for (const native of [true, false]) {
    const store = await connect(t);
    let seen: ModelRequest | undefined;
    let found = "";
    const plugins = model(async (request) => {
      seen = request;
      found = (await request.callTool("find", {})).text;
      return answer("答え");
    });
    const main = plugins.get(conf.bots[0]!.llm)!;
    plugins.set(conf.bots[0]!.llm, { ...main, tools: native ? ["web"] : [] });
    const worker = new Worker(store, conf, plugins, { pollMs: 20 }, undefined, toolbox);
    await worker.start();
    cleanup(t, () => worker.drain());
    const thread = await say(store, "https://example.com を読んで");
    await until("答え終わる", idle(store, thread));
    assert.equal(seen!.functions.some(({ name }) => name === "find"), !native);
    assert.equal(seen!.systemPrompt.includes("探し方"), !native);
    assert.deepEqual(seen!.tools, native ? ["web"] : []);
    assert.doesNotMatch(seen!.systemPrompt, /次の道具を使えません/);
    if (!native) assert.equal(found, "https://example.com を読んで");
  }
  assert.deepEqual(toolbox.standIns(), ["web"]);
});
