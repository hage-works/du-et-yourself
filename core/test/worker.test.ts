import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { newId } from "../src/id.ts";
import { chooserPrompt, parseDecision } from "../src/choice.ts";
import type { Config } from "../src/config.ts";
import { fillOptions, pickByKey } from "../src/options.ts";
import { today } from "../src/time.ts";
import type { ModelPlugin, ModelRequest } from "../src/ports.ts";
import { buildPrompt, Worker, type WorkerOptions } from "../src/worker.ts";
import { LostLeaseError, type RedisStore } from "../src/redis/store.ts";
import { answer, cleanup, config, connect, model, say, stateOf, texts, until } from "./helpers.ts";

async function startWorker(
  t: TestContext, store: RedisStore, run: Parameters<typeof model>[0], options: Partial<WorkerOptions> = {}, conf = config,
): Promise<Worker> {
  const worker = new Worker(store, conf, model(run), { pollMs: 20, ...options });
  await worker.start();
  cleanup(t, () => worker.drain());
  return worker;
}

const idle = (store: RedisStore, threadId: string) => async () => (await stateOf(store, threadId)) === "idle";

function waitForAbort({ signal }: ModelRequest): Promise<never> {
  return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
}

test("指示に答え、2 回目はセッションの続きから始める", async (t) => {
  const store = await connect(t);
  const requests: ModelRequest[] = [];
  await startWorker(t, store, async (request) => {
    requests.push(request);
    return answer(`答え${requests.length}`, `session-${requests.length}`);
  });
  const thread = await say(store, "1 つ目");
  await until("1 つ目の答え", idle(store, thread));
  await say(store, "2 つ目", thread);
  await until("2 つ目の答え", async () => (await texts(store, thread, "bot")).length === 2);

  assert.deepEqual(await texts(store, thread, "bot"), ["答え1", "答え2"]);
  assert.equal(requests[1]?.resume?.sessionId, "session-1");
  assert.equal(requests[1]?.prompt, "2 つ目");
});

test("同じ会話は 1 つずつ進め、実行中に届いた指示は次の 1 回にまとめる", async (t) => {
  const a = await connect(t);
  const other = await connect(t, a.keys.prefix);
  const prompts: string[] = [];
  let running = 0;
  let release = () => {};
  const run = async (request: ModelRequest) => {
    assert.equal(++running, 1);
    prompts.push(request.prompt);
    if (prompts.length === 1) await new Promise<void>((resolve) => { release = resolve; });
    running--;
    return answer("ok");
  };
  await startWorker(t, a, run);
  await startWorker(t, other, run);
  const thread = await say(a, "A");
  await until("実行の開始", () => prompts.length === 1);
  await say(a, "B", thread);
  await say(other, "C", thread);
  release();
  await until("終了", idle(a, thread));
  assert.deepEqual(prompts, ["A", "B\n\nC"]);
});

test("別の会話は並行して進める", async (t) => {
  const store = await connect(t);
  let running = 0;
  let most = 0;
  await startWorker(t, store, async () => {
    most = Math.max(most, ++running);
    await until("2 つ同時", () => most === 2);
    running--;
    return answer("ok");
  });
  const threads = [await say(store, "A"), await say(store, "B")];
  for (const thread of threads) await until("終了", idle(store, thread));
  assert.equal(most, 2);
});

test("同じ ID の指示は、2 回届いても 1 回だけ実行する", async (t) => {
  const store = await connect(t);
  let runs = 0;
  const id = newId();
  const thread = await say(store, "A", newId(), id);
  await say(store, "A", thread, id);
  await startWorker(t, store, async () => { runs++; return answer("ok"); });
  await until("終了", idle(store, thread));
  await say(store, "A", thread, id);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(runs, 1);
});

test("別の Pod で押した「停止」が、実行中のタスクを止め、待っている指示も取り消す", async (t) => {
  const store = await connect(t);
  const other = await connect(t, store.keys.prefix);
  let runs = 0;
  await startWorker(t, store, async (request) => { runs++; return waitForAbort(request); });
  const thread = await say(store, "A");
  await until("実行の開始", () => runs === 1);
  await say(store, "B", thread);
  assert.equal((await other.stop(thread)).stopped, true);
  await until("停止", idle(store, thread));
  assert.equal(runs, 1);
  assert.deepEqual(await texts(store, thread, "notice"), ["停止しました。"]);
  assert.equal((await other.stop(thread)).stopped, false);
});

test("Pod が落ちると、別の Pod が同じタスクを引き取り、古い Pod の書き込みは拒否される", async (t) => {
  const store = await connect(t);
  const thread = await say(store, "A");
  // 取った直後に落ちた Pod。期限を延ばさない。
  const dead = await store.claim(newId(), 100);
  assert.ok(dead);
  let request: ModelRequest | undefined;
  await startWorker(t, store, async (r) => { request = r; return answer("引き取った答え"); });
  await until("引き取り", idle(store, thread));

  assert.deepEqual(await texts(store, thread, "bot"), ["引き取った答え"]);
  assert.equal(request?.resume, undefined);
  assert.equal((await store.get("tasks", dead.taskId))?.attempt, 2);
  await assert.rejects(store.finish(dead, []), LostLeaseError);
  await assert.rejects(store.writeAs(dead, []), LostLeaseError);
});

test("長く動くタスクは、期限を延ばし続けるので引き取られない", async (t) => {
  const store = await connect(t);
  const other = await connect(t, store.keys.prefix);
  let runs = 0;
  const run = async () => {
    runs++;
    await new Promise((resolve) => setTimeout(resolve, 900));
    return answer("ok");
  };
  await startWorker(t, store, run, { leaseMs: 300 });
  await startWorker(t, other, run, { leaseMs: 300 });
  const thread = await say(store, "A");
  await until("終了", async () => (await texts(store, thread, "bot")).length === 1);
  assert.equal(runs, 1);
});

test("何度も途中で落ちるタスクは中止する", async (t) => {
  const store = await connect(t);
  const thread = await say(store, "A");
  for (let i = 0; i < 3; i++) {
    assert.ok(await store.claim(newId(), 1));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  let runs = 0;
  await startWorker(t, store, async () => { runs++; return answer("ok"); });
  await until("中止", idle(store, thread));
  assert.equal(runs, 0);
  assert.match((await texts(store, thread, "notice"))[0] ?? "", /3 回続けて/);
});

test("1 日の回数の上限に達したら、モデルを呼ばない", async (t) => {
  const store = await connect(t);
  let runs = 0;
  const limited = { ...config, models: { fake: { ...config.models.fake!, maxRunsPerDay: 1 } } };
  await startWorker(t, store, async () => { runs++; return answer("ok"); }, {}, limited);
  const first = await say(store, "A");
  await until("1 回目", idle(store, first));
  const second = await say(store, "B");
  await until("2 回目", idle(store, second));
  assert.equal(runs, 1);
  assert.match((await texts(store, second, "notice"))[0] ?? "", /今日の上限（1 回）/);
});

test("失敗した後は、保存済みの会話から作り直す", async (t) => {
  const store = await connect(t);
  const requests: ModelRequest[] = [];
  await startWorker(t, store, async (request) => {
    requests.push(request);
    if (requests.length === 2) throw new Error("壊れた");
    return answer("答え");
  });
  const thread = await say(store, "A");
  for (const [n, text] of [[2, "B"], [3, "C"]] as const) {
    await until("終了", idle(store, thread));
    await say(store, text, thread);
    await until("次の実行", () => requests.length === n);
  }
  await until("終了", idle(store, thread));
  assert.match((await texts(store, thread, "notice"))[0] ?? "", /壊れた/);
  assert.equal(requests[2]?.resume, undefined);
  assert.match(requests[2]?.prompt ?? "", /"text":"A".*"text":"答え".*"text":"B"/);
});

test("終了の合図の後は新しいタスクを取らず、途中のタスクは終わらせる", async (t) => {
  const store = await connect(t);
  let runs = 0;
  let release = () => {};
  const worker = await startWorker(t, store, async () => {
    runs++;
    await new Promise<void>((resolve) => { release = resolve; });
    return answer("ok");
  });
  const thread = await say(store, "A");
  await until("実行の開始", () => runs === 1);
  const drained = worker.drain();
  const waiting = await say(store, "B");
  release();
  await drained;
  assert.deepEqual(await texts(store, thread, "bot"), ["ok"]);
  assert.equal(await stateOf(store, waiting), "queued");
  assert.equal(runs, 1);
});

test("会話の記録は、古いものから上限まで削って渡す", () => {
  const message = (id: string, role: "user" | "bot", text: string) => ({ id, data: { threadId: "t", role, text, createdAt: 0 } });
  const prompt = buildPrompt([message("1", "user", "x".repeat(50_000)), message("2", "bot", "y".repeat(20_000)), message("3", "user", "今")], ["3"], true);
  assert.ok(!prompt.includes("xxx"));
  assert.ok(prompt.includes("yyy"));
  assert.ok(prompt.endsWith("今"));
});

test("2 人以上が書いた会話では、だれの指示かをモデルに伝える", () => {
  const from = (id: string, text: string, name: string) =>
    ({ id, data: { threadId: "t", role: "user" as const, text, createdAt: 0, author: { id: name, name } } });
  assert.equal(buildPrompt([from("1", "A", "alice"), from("2", "B", "alice")], ["2"], false), "B");
  const both = [from("1", "A", "alice"), from("2", "B", "bob")];
  assert.equal(buildPrompt(both, ["2"], false), "bob からの指示:\nB");
  assert.match(buildPrompt(both, ["2"], true), /"name":"alice","text":"A"/);
});

const two = {
  ...config,
  models: {
    fake: { ...config.models.fake!, description: "賢い" },
    home: { plugin: "llama-server", model: "home-model", maxRunsPerDay: 100, settings: {} },
  },
};
const messageOf = async (store: RedisStore, thread: string, role: string) =>
  (await store.listMessages(thread)).findLast((m) => m.data.role === role)?.data;

/** 2 つのモデルを持つ Worker。呼ばれたモデルの名前を、順に残す。 */
async function startTwo(t: TestContext, store: RedisStore, fake: ModelPlugin["run"], home: ModelPlugin["run"], check?: ModelPlugin["check"]) {
  const called: string[] = [];
  const worker = new Worker(store, two, new Map<string, ModelPlugin>([
    ["fake", { name: "fake", tools: ["web"], run: (request) => { called.push("fake"); return fake(request); } }],
    ["home", { name: "home", tools: [], run: (request) => { called.push("home"); return home(request); }, ...(check && { check }) }],
  ]), { pollMs: 20 });
  await worker.start();
  cleanup(t, () => worker.drain());
  return called;
}

test("人が選んだモデルが答え、次の指示で別のモデルに変えても、会話の記録が伝わる", async (t) => {
  const store = await connect(t);
  const requests: ModelRequest[] = [];
  const run = async (request: ModelRequest) => { requests.push(request); return answer(`${request.model}の答え`); };
  await startTwo(t, store, run, async (request) => { requests.push(request); return { kind: "answer", text: "家の答え", usage: null, costUsd: null }; });
  const thread = await say(store, "A");
  await until("1 回目", idle(store, thread));
  await say(store, "B", thread, newId(), { by: "person", llm: "home" });
  await until("2 回目", async () => (await texts(store, thread, "bot")).length === 2);
  assert.deepEqual((await messageOf(store, thread, "bot"))?.answeredBy, { llm: "home", model: "home-model", chosenBy: "person" });
  assert.match(requests[1]!.prompt, /fake-modelの答え/);
  assert.deepEqual(requests[1]!.tools, []);
  assert.match(requests[1]!.systemPrompt, /使えません: web/);
  await until("2 回目の終わり", idle(store, thread));
  await say(store, "C", thread, newId(), { by: "person", llm: "fake" });
  await until("3 回目", async () => (await texts(store, thread, "bot")).length === 3);
  // 家のモデルが答えた分を知らない前のセッションは、続きに使わない。
  assert.equal(requests[2]!.resume, undefined);
  assert.match(requests[2]!.prompt, /家の答え/);
});

test("利用枠が切れても、別のモデルに勝手に切り替えない", async (t) => {
  const store = await connect(t);
  const called = await startTwo(t, store, async () => ({ kind: "limited", resetsAt: Date.now() }), async () => answer("家"));
  const thread = await say(store, "A", newId(), newId(), { by: "person", llm: "fake" });
  await until("終了", idle(store, thread));
  assert.deepEqual(called, ["fake"]);
  assert.match((await texts(store, thread, "notice"))[0] ?? "", /fake の利用枠を使い切りました.*に戻ります/);
});

test("眠っている相手を選んだら、起こし方を知らせて終える", async (t) => {
  const store = await connect(t);
  await startTwo(t, store, async () => answer("x"), async () => ({ kind: "unavailable", reason: "眠っています。起こしてください。" }));
  const thread = await say(store, "A", newId(), newId(), { by: "person", llm: "home" });
  await until("終了", idle(store, thread));
  assert.deepEqual(await texts(store, thread, "notice"), ["眠っています。起こしてください。"]);
});

test("任されたら AI がモデルを選び、理由を残す。枠が切れた相手には頼めないことも材料になる", async (t) => {
  const store = await connect(t);
  const prompts: string[] = [];
  const called = await startTwo(t, store, async () => ({ kind: "limited" }), async ({ prompt }) => {
    prompts.push(prompt);
    return answer(prompts.length === 1 ? '```json\n{"model":"home","reason":"軽い相談だから"}\n```' : "家の答え");
  });
  const thread = await say(store, "A", newId(), newId(), { by: "ai" });
  await until("終了", idle(store, thread));
  assert.deepEqual(called, ["fake", "home", "home"]);
  assert.match(prompts[0]!, /賢い/);
  assert.match(prompts[0]!, /利用枠を使い切りました/);
  assert.deepEqual((await messageOf(store, thread, "bot"))?.answeredBy, { llm: "home", model: "home-model", chosenBy: "ai", reason: "軽い相談だから" });
});

test("AI は決めずに人に聞ける。眠っているモデルには判断を頼まず、材料として伝える", async (t) => {
  const store = await connect(t);
  let prompt = "";
  const called = await startTwo(t, store, async (request) => {
    prompt = request.prompt;
    return answer('{"model":null,"reason":"枠が戻るまで待てますか"}');
  }, async () => answer("x"), async () => ({ ready: false, reason: "眠っています" }));
  const thread = await say(store, "A", newId(), newId(), { by: "ai" });
  await until("終了", idle(store, thread));
  assert.deepEqual(called, ["fake"]);
  assert.match(prompt, /眠っています/);
  assert.match((await texts(store, thread, "notice"))[0] ?? "", /枠が戻るまで待てますか/);
});

test("枠の残りを、AI が読める形で材料に入れる", () => {
  const view = { name: "a", options: [{ model: "m", name: "m", note: null, efforts: [], effort: null, refused: null }], description: null, tools: [], reads: [], used: 0, limit: 1, availability: { ready: true as const } };
  const prompt = chooserPrompt("A", [], [{
    ...view, quota: { windows: [{ label: "週", usedPercent: 62, resetsAt: Date.now() + 1e6 }, { label: "5 時間", usedPercent: 90, resetsAt: 1 }], credits: null, asOf: 1 },
  }], new Map());
  assert.match(prompt, /"残り": "38%"/);
  assert.match(prompt, /戻ったはず/);
});

test("読めない返事と、知らないモデルの名前は、AI の判断として扱わない", () => {
  assert.equal(parseDecision("home がよい"), null);
  assert.equal(parseDecision('{"model":"home"}'), null);
  assert.deepEqual(parseDecision('{"model":"home","effort":"すごく","reason":"x"}'), { model: "home", reason: "x" });
  assert.match(String(pickByKey(two, "gpt")), /ありません/);
});

const EFFORTS = ["low", "medium", "high"] as const;
/** 1 つの契約で 2 つのモデルを選べる設定と、それを使う Worker。 */
async function startMany(t: TestContext, store: RedisStore, reply: (request: ModelRequest) => string = () => "はい") {
  const many: Config = { ...structuredClone(two), bots: [{ ...two.bots[0]!, effort: "low" }] };
  fillOptions(many, new Map([["fake", { models: [{ id: "fake-model", name: "新しい版", efforts: EFFORTS, effort: "medium" }, { id: "older", name: "前の版", efforts: EFFORTS, effort: "medium" }] }]]));
  const asked: string[] = [];
  const run: ModelPlugin["run"] = async (request) => { asked.push(`${request.model} ${request.effort}`); return answer(reply(request)); };
  const worker = new Worker(store, many, new Map([["fake", { name: "fake", tools: ["web"], run }], ["home", { name: "home", tools: [], run }]]), { pollMs: 20 });
  await worker.start();
  cleanup(t, () => worker.drain());
  const done = (thread: string, count: number) => until(`${count} 回目`, async () => (await texts(store, thread, "bot")).length === count && await idle(store, thread)());
  return { asked, done };
}

test("同じ契約の別のモデルとエフォートを選べて、上限は合わせて数える。選ばずに始まった回は、前に選んだものを続ける", async (t) => {
  const store = await connect(t);
  const { asked, done } = await startMany(t, store);
  const thread = await say(store, "A");
  await done(thread, 1);
  await say(store, "B", thread, newId(), { by: "person", llm: "fake", model: "older", effort: "high" });
  await done(thread, 2);
  const id = newId();
  await store.submit(thread, id, [{ table: "messages", id, data: { threadId: thread, role: "event", text: "CI が失敗しました", createdAt: Date.now(), event: { kind: "watch", id, title: "PR" } } }]);
  await done(thread, 3);
  await say(store, "C", thread, newId(), { by: "person", llm: "home", effort: "high" });
  await done(thread, 4);
  assert.deepEqual(asked, ["fake-model low", "older high", "older high", "home-model undefined"]);
  assert.equal(await store.runsOn(today(), "fake"), 3);
  const answers = (await store.listMessages(thread)).flatMap(({ data }) => data.answeredBy ?? []);
  assert.deepEqual(answers[1], { llm: "fake", model: "older", effort: "high", chosenBy: "person" });
});

test("任せると、AI がモデルの版とエフォートも決め、続きの回は聞き直さない", async (t) => {
  const store = await connect(t);
  const { asked, done } = await startMany(t, store, ({ systemPrompt }) => (/どのモデルが答えるのがよいか/.test(systemPrompt) ? '{"model":"older","effort":"high","reason":"難しいから"}' : "はい"));
  const thread = await say(store, "A", newId(), newId(), { by: "ai" });
  await done(thread, 1);
  const id = newId();
  await store.submit(thread, id, [{ table: "messages", id, data: { threadId: thread, role: "event", text: "時刻です", createdAt: Date.now(), event: { kind: "schedule", id, title: "朝" } } }]);
  await done(thread, 2);
  assert.deepEqual(asked, ["fake-model low", "older high", "older high"]);
});

test("設定から外したモデルを選んでいたら、別のモデルに替えずに伝える", async (t) => {
  const store = await connect(t);
  const { asked } = await startMany(t, store);
  const thread = await say(store, "A", newId(), newId(), { by: "person", llm: "fake", model: "retired" });
  await until("終了", idle(store, thread));
  assert.deepEqual(asked, []);
  assert.match((await texts(store, thread, "notice"))[0]!, /retired は、いまの設定では選べません/);
});
