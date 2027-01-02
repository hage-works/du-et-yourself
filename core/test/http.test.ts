import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Worker } from "../src/worker.ts";
import { createApp } from "../src/http/app.ts";
import { changesResponse } from "../src/http/changes.ts";
import { ModelCatalog } from "../src/models.ts";
import type { RedisStore } from "../src/redis/store.ts";
import type { Changes, Snapshot, Status } from "../src/views.ts";
import type { AuthPlugin, ModelPlugin } from "../src/ports.ts";
import { answer, cleanup, config, connect, model, say, stateOf, until } from "./helpers.ts";

const ORIGIN = "http://localhost:8080";

function client(store: RedisStore) {
  const handle = createApp({ store, config, models: new ModelCatalog(store, config, new Map()), allowedHosts: ["localhost:8080"], auth: null });
  return async (path: string, input?: unknown, headers: Record<string, string> = {}, origin = ORIGIN) => {
    const response = await handle(new Request(`${origin}/api/${path}`, input === undefined ? { headers } : {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(input),
    }));
    return { status: response.status, body: await response.json() as any };
  };
}

async function startWorker(t: TestContext, store: RedisStore) {
  const worker = new Worker(store, config, model(async ({ prompt, onText }) => {
    onText("途中");
    return answer(`${prompt}への答え`);
  }), { pollMs: 20 });
  await worker.start();
  cleanup(t, () => worker.drain());
}

test("会話を作り、答えを受け取り、続けて指示できる", async (t) => {
  const store = await connect(t);
  await startWorker(t, store);
  const api = client(store);
  const threadId = randomUUID();
  const created = await api("threads", { threadId, botId: "bot", id: randomUUID(), text: "一つ目\n詳しい話" });
  assert.equal(created.status, 201);
  assert.equal(created.body.thread.id, threadId);
  assert.deepEqual(created.body.messages.map((m: any) => m.text), ["一つ目\n詳しい話"]);
  const path = `threads/${threadId}`;
  await until("答え", async () => (await api(path)).body.messages.length === 2);
  assert.equal((await api(`${path}/messages`, { id: randomUUID(), text: "二つ目" })).status, 202);
  await until("答え", async () => (await api(path)).body.messages.length === 4);
  const { body } = await api(path);
  assert.deepEqual(body.messages.map((m: any) => m.text), ["一つ目\n詳しい話", "一つ目\n詳しい話への答え", "二つ目", "二つ目への答え"]);
  assert.equal(body.thread.title, "一つ目");
  assert.equal((await api("status")).body.runs[0].used, 2);
});

test("会話を作る指示を送り直しても、会話は 1 つだけ。使われている ID では作れない", async (t) => {
  const store = await connect(t);
  const api = client(store);
  const input = { threadId: randomUUID(), botId: "bot", id: randomUUID(), text: "A" };
  assert.deepEqual((await api("threads", input)).body, (await api("threads", input)).body);
  assert.equal((await store.recentThreadIds(10)).length, 1);
  assert.equal((await api("threads", { ...input, id: randomUUID(), text: "B" })).status, 409);
  assert.deepEqual((await api(`threads/${input.threadId}`)).body.messages.map((m: any) => m.text), ["A"]);
});

type Event = { type: string; id: string; data: Changes & Snapshot };

/** 変化の窓口につなぎ、done が真になるまで受け取る。 */
async function readChanges(store: RedisStore, after: string | null, done: (events: Event[]) => boolean): Promise<Event[]> {
  const handle = createApp({ store, config, models: new ModelCatalog(store, config, new Map()), allowedHosts: ["localhost:8080"], auth: null });
  const abort = new AbortController();
  const response = await handle(new Request(`${ORIGIN}/api/changes${after ? `?after=${after}` : ""}`, { signal: abort.signal }));
  const events: Event[] = [];
  let buffer = "";
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream() as any) as any) {
    const parts = (buffer + chunk).split("\n\n");
    buffer = parts.pop()!;
    for (const part of parts) {
      const [, type, id, data] = part.match(/^event: (.*)\nid: (.*)\ndata: (.*)$/) ?? [];
      if (data) events.push({ type: type!, id: id!, data: JSON.parse(data) });
    }
    if (done(events)) break;
  }
  abort.abort();
  return events;
}

const messagesIn = (events: Event[]) => events.flatMap((e) => (e.type === "changes" ? e.data.messages.map((m) => m.text) : []));

test("変化が起きた順に届き、別の Pod につなぎ直しても続きから受け取れる", async (t) => {
  const store = await connect(t);
  const other = await connect(t, store.keys.prefix);
  await startWorker(t, store);
  const thread = await say(store, "A");
  await until("終了", async () => (await stateOf(store, thread)) === "idle");

  const [snapshot] = await readChanges(other, null, (events) => events.length === 1);
  assert.equal(snapshot!.type, "snapshot");
  assert.deepEqual(snapshot!.data.threads.map(({ id, state }) => [id, state]), [[thread, "idle"]]);

  // 切れている間に進んだ分を、もう片方の Pod から受け取る。
  await say(store, "B", thread);
  const rest = await readChanges(store, snapshot!.id, (events) => messagesIn(events).length === 2);
  assert.ok(rest.every((event) => event.type === "changes"));
  assert.deepEqual(messagesIn(rest), ["B", "Bへの答え"]);
  assert.deepEqual(rest.flatMap((e) => e.data.texts).map(({ offset, text }) => [offset, text]), [[0, "途中"]]);

  const again = await readChanges(other, snapshot!.id, (events) => messagesIn(events).length === 2);
  assert.deepEqual(messagesIn(again), messagesIn(rest));
  assert.equal(again.at(-1)!.id, rest.at(-1)!.id);
});

test("続きの位置が残っていなければ、いまの全体から流し直す", async (t) => {
  const store = await connect(t);
  const thread = await say(store, "A");
  const [event] = await readChanges(store, "1-1", (events) => events.length === 1);
  assert.equal(event!.type, "snapshot");
  assert.deepEqual(event!.data.threads.map(({ id, state }) => [id, state]), [[thread, "queued"]]);
});

test("答えている途中につなぐと、そこまでの文字と続きが届く", async (t) => {
  const store = await connect(t);
  let more = () => {};
  const worker = new Worker(store, config, model(async ({ onText }) => {
    onText("前半");
    await new Promise<void>((resolve) => { more = resolve; });
    onText("後半");
    return answer("前半後半");
  }), { pollMs: 20 });
  await worker.start();
  cleanup(t, () => worker.drain());
  const thread = await say(store, "A");
  await until("前半", async () => (await store.viewDrafts([thread])).length === 1);

  const events = await readChanges(store, null, (seen) => {
    if (seen.length === 1) more();
    return messagesIn(seen).length === 1;
  });
  assert.deepEqual(events[0]!.data.drafts.map((d) => d.text), ["前半"]);
  assert.equal(events[0]!.data.threads[0]!.state, "running");
  assert.deepEqual(events.slice(1).flatMap((e) => e.data.texts).map(({ offset, text }) => [offset, text]), [[2, "後半"]]);
  assert.deepEqual(messagesIn(events), ["前半後半"]);
  assert.deepEqual(await store.viewDrafts([thread]), []);
});

test("ほかのサイトや知らない名前からの操作を断る", async (t) => {
  const store = await connect(t);
  const api = client(store);
  const input = { threadId: randomUUID(), botId: "bot", id: randomUUID(), text: "A" };
  assert.equal((await api("threads", input, { origin: "https://evil.example" })).status, 403);
  assert.equal((await api("threads", input, { origin: "null" })).status, 403);
  assert.equal((await api("status", undefined, {}, "http://evil.example:8080")).status, 403);
  assert.equal((await api("threads", input, { "content-type": "text/plain" })).status, 415);
  assert.deepEqual(await store.recentThreadIds(1), []);
});

test("形の正しくない指示を断る", async (t) => {
  const api = client(await connect(t));
  const threadId = randomUUID();
  assert.equal((await api("threads", { threadId, botId: "none", id: randomUUID(), text: "A" })).status, 400);
  assert.equal((await api("threads", { threadId: "1", botId: "bot", id: randomUUID(), text: "A" })).status, 400);
  assert.equal((await api("threads", { threadId, botId: "bot", id: "1", text: "A" })).status, 400);
  assert.equal((await api("threads", { threadId, botId: "bot", id: randomUUID(), text: " " })).status, 400);
  assert.equal((await api(`threads/${randomUUID()}`)).status, 404);
});

/** Cookie に書いた名前の人として通す、試験用の認証。 */
const auth: AuthPlugin = {
  name: "fake",
  authenticate: async (request) => {
    const id = request.headers.get("cookie");
    return id === "alice" || id === "bob" ? { id, name: id.toUpperCase() } : null;
  },
  challenge: () => new Response(null, { status: 303, headers: { location: "/auth/login" } }),
  handle: async (request) => (new URL(request.url).pathname === "/auth/login" ? new Response("login") : null),
};

test("ログインしていない人には、生存確認とログインの場所のほかは何も返さない", async (t) => {
  const store = await connect(t);
  const site = () => new Response("page");
  const handle = createApp({ store, config, models: new ModelCatalog(store, config, new Map()), allowedHosts: ["localhost:8080"], auth, site });
  const get = (path: string, init: RequestInit = {}, origin = ORIGIN) => handle(new Request(`${origin}${path}`, init));
  const thread = await say(store, "A");

  for (const path of ["/api/bots", "/api/status", "/api/changes", `/api/threads/${thread}`, "/api/none"]) {
    assert.equal((await get(path)).status, 401, path);
    assert.equal((await get(path, { headers: { cookie: "bad" } })).status, 401, path);
  }
  for (const path of ["/api/threads", `/api/threads/${thread}/messages`, `/api/threads/${thread}/stop`, "/"]) {
    assert.equal((await get(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401, path);
  }
  for (const path of ["/", "/chat/x", "/_next/static/a.js", "//api/bots", "/API/bots"]) {
    assert.equal((await get(path)).headers.get("location"), "/auth/login", path);
  }
  assert.equal((await get("/healthz")).status, 200);
  assert.equal(await (await get("/auth/login")).text(), "login");
  assert.equal((await get("/auth/none")).status, 404);
  // ログインの場所も、ほかのサイトや知らない名前からは使わせない。
  assert.equal((await get("/auth/login", { method: "POST", headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await get("/auth/login", {}, "http://evil.example:8080")).status, 403);

  const headers = { cookie: "alice" };
  assert.equal(await (await get("/", { headers })).text(), "page");
  assert.equal((await (await get("/api/status", { headers })).json() as any).user.id, "alice");
});

test("つないだままの相手がログアウトしたら、変化を流すのをやめる", async (t) => {
  const store = await connect(t);
  t.mock.timers.enable({ apis: ["setInterval"] });
  let allowed = true;
  const response = changesResponse(store, null, new AbortController().signal, async () => allowed);
  const reader = response.body!.getReader();
  await reader.read();
  t.mock.timers.tick(15_000);
  await reader.read();
  allowed = false;
  t.mock.timers.tick(15_000);
  while (!(await reader.read()).done);
});

test("Pod の間で共有する値は、期限が来ると消える", async (t) => {
  const store = await connect(t);
  const { shared } = await connect(t, store.keys.prefix);
  await store.shared.set("a", "1", 60);
  assert.equal(await shared.get("a"), "1");
  await shared.delete("a");
  assert.equal(await store.shared.get("a"), null);
  assert.deepEqual([await store.shared.increment("n", 1), await shared.increment("n", 60)], [1, 2]);
  // 期限は、2 回目に延びない。
  await until("期限切れ", async () => (await shared.get("n")) === null, 3000);
});

test("だれが会話を作り、どの指示を書いたかを残す。会話は全員に見える", async (t) => {
  const store = await connect(t);
  const handle = createApp({ store, config, models: new ModelCatalog(store, config, new Map()), allowedHosts: ["localhost:8080"], auth });
  const as = async (cookie: string, path: string, input?: unknown) => {
    const headers = { cookie, "content-type": "application/json" };
    const response = await handle(new Request(`${ORIGIN}/api/${path}`, input === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(input) }));
    return await response.json() as any;
  };
  const threadId = randomUUID();
  // 名乗る名前は、送られてきた中身からは取らない。
  await as("alice", "threads", { threadId, botId: "bot", id: randomUUID(), text: "A", author: { id: "bob", name: "BOB" } });
  await as("bob", `threads/${threadId}/messages`, { id: randomUUID(), text: "B" });
  const { messages } = await as("bob", `threads/${threadId}`);
  assert.deepEqual(messages.map((m: any) => [m.text, m.author.name]), [["A", "ALICE"], ["B", "BOB"]]);
  assert.deepEqual((await store.get("threads", threadId))?.createdBy, { id: "alice", name: "ALICE" });
});

test("モデルを選ぶ材料を返し、選んだモデルを指示と一緒に残す", async (t) => {
  const store = await connect(t);
  const api = client(store);
  assert.deepEqual((await api("models")).body, [
    { name: "fake", options: [{ model: "fake-model", name: "fake", note: null, efforts: [], effort: null, refused: null }], description: null, tools: [], reads: [], used: 0, limit: 100, availability: { ready: true }, quota: null },
  ]);
  const input = { threadId: randomUUID(), botId: "bot", id: randomUUID(), text: "A" };
  assert.equal((await api("threads", { ...input, choice: { by: "person", llm: "gpt" } })).status, 400);
  for (const choice of [{ by: "person", llm: "fake", model: "other" }, { by: "person", llm: "fake", effort: "high" }, { by: "person", llm: "fake", effort: "すごく" }]) {
    assert.equal((await api("threads", { ...input, choice })).status, 400, JSON.stringify(choice));
  }
  const { body } = await api("threads", { ...input, choice: { by: "ai" } });
  assert.deepEqual(body.messages[0].choice, { by: "ai" });
});

test("枠の残りをプラグインごとに返し、1 つが失敗してもほかは返す", async (t) => {
  const store = await connect(t);
  const quota = { windows: [{ label: "週", usedPercent: 62, resetsAt: null }], credits: null, asOf: 1 };
  const plugin = (name: string, read?: () => Promise<typeof quota>): ModelPlugin => ({
    name, tools: [], run: async () => answer(""), ...(read && { quota: read }),
  });
  const shared = plugin("a", async () => quota);
  const plugins = new Map([
    ["opus", shared], ["haiku", shared], ["broken", plugin("b", async () => { throw new Error("読めません"); })], ["local", plugin("c")],
  ]);
  const handle = createApp({ store, config, allowedHosts: ["localhost:8080"], auth: null, models: new ModelCatalog(store, config, plugins), plugins });
  const { quotas } = await (await handle(new Request("http://localhost:8080/api/status"))).json() as Status;
  assert.deepEqual(quotas, [
    { plugin: "a", models: ["opus", "haiku"], quota },
    { plugin: "b", models: ["broken"], quota: null },
  ]);
});
