import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Worker } from "../src/core/worker.ts";
import { createApp } from "../src/http/app.ts";
import type { RedisStore } from "../src/redis/store.ts";
import { answer, cleanup, config, connect, model, until } from "./helpers.ts";

const ORIGIN = "http://localhost:8080";

function client(store: RedisStore) {
  const handle = createApp({ store, config, allowedHosts: ["localhost:8080"] });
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
  const created = await api("threads", { botId: "bot", id: randomUUID(), text: "一つ目\n詳しい話" });
  assert.equal(created.status, 201);
  const path = `threads/${created.body.id}`;
  await until("答え", async () => (await api(path)).body.messages.length === 2);
  assert.equal((await api(`${path}/messages`, { id: randomUUID(), text: "二つ目" })).status, 202);
  await until("答え", async () => (await api(path)).body.messages.length === 4);
  const { body } = await api(path);
  assert.deepEqual(body.messages.map((m: any) => m.text), ["一つ目\n詳しい話", "一つ目\n詳しい話への答え", "二つ目", "二つ目への答え"]);
  assert.equal(body.title, "一つ目");
  assert.equal((await api("threads")).body.length, 1);
  assert.equal((await api("status")).body.runs[0].used, 2);
});

test("会話を作る指示を送り直しても、会話は 1 つだけ", async (t) => {
  const store = await connect(t);
  const api = client(store);
  const input = { botId: "bot", id: randomUUID(), text: "A" };
  const [first, second] = [await api("threads", input), await api("threads", input)];
  assert.equal(first.body.id, second.body.id);
  assert.equal((await api("threads")).body.length, 1);
});

test("別の Pod につながっていても途中経過が届き、切れた所から受け取り直せる", async (t) => {
  const store = await connect(t);
  const other = await connect(t, store.keys.prefix);
  await startWorker(t, store);
  const { body: { id } } = await client(store)("threads", { botId: "bot", id: randomUUID(), text: "A" });
  await until("終了", async () => !(await store.isActive(id)));

  const handle = createApp({ store: other, config, allowedHosts: ["localhost:8080"] });
  const read = async (lastEventId: string, count: number) => {
    const abort = new AbortController();
    const response = await handle(new Request(`${ORIGIN}/api/threads/${id}/events`, { headers: { "last-event-id": lastEventId }, signal: abort.signal }));
    let text = "";
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream() as any) as any) {
      text += chunk;
      if (text.split("\n\n").length > count) break;
    }
    abort.abort();
    return text;
  };
  const all = await read("0-0", 4);
  assert.match(all, /"type":"text".*"text":"途中"/);
  const ids = [...all.matchAll(/^id: (.*)$/gm)].map((m) => m[1]!);
  assert.equal((await read(ids[0]!, ids.length - 1)).match(/^id: /gm)?.length, ids.length - 1);
});

test("ほかのサイトや知らない名前からの操作を断る", async (t) => {
  const store = await connect(t);
  const api = client(store);
  const input = { botId: "bot", id: randomUUID(), text: "A" };
  assert.equal((await api("threads", input, { origin: "https://evil.example" })).status, 403);
  assert.equal((await api("threads", input, { origin: "null" })).status, 403);
  assert.equal((await api("threads", undefined, {}, "http://evil.example:8080")).status, 403);
  assert.equal((await api("threads", input, { "content-type": "text/plain" })).status, 415);
  assert.equal((await api("threads")).body.length, 0);
});

test("形の正しくない指示を断る", async (t) => {
  const api = client(await connect(t));
  assert.equal((await api("threads", { botId: "none", id: randomUUID(), text: "A" })).status, 400);
  assert.equal((await api("threads", { botId: "bot", id: "1", text: "A" })).status, 400);
  assert.equal((await api("threads", { botId: "bot", id: randomUUID(), text: " " })).status, 400);
  assert.equal((await api(`threads/${randomUUID()}`)).status, 404);
});
