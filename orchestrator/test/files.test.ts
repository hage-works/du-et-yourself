import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { Files } from "@du-et-yourself/core/files";
import { createApp } from "@du-et-yourself/core/http/app";
import { ModelCatalog } from "@du-et-yourself/core/models";
import { RedisStore } from "@du-et-yourself/core/redis/store";
import { Toolbox } from "@du-et-yourself/core/tools";
import type { ThreadDetail } from "@du-et-yourself/core/views";
import { Worker } from "@du-et-yourself/core/worker";
import { llamaServer } from "@du-et-yourself/plugin-llama-server/plugin";
import { listen } from "@du-et-yourself/relay/testing";
import { startHome } from "./home.ts";

/** Bot が作る画像と、付ける画像。 */
const DRAWN = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAD0lEQVR42mNk+M9QDwUMAA4DAYAPXqXNAAAAAElFTkSuQmCC";
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("画像と表を付けて頼むと、モデルが画像を見て、作業環境で表を直し、作った図も見て確かめ、直した表を画面から受け取れる", async (t) => {
  const home = await startHome(t);
  const turns: (string | [name: string, input: object])[] = [
    ["shell", { command: "sed 's/,1$/,2/' attachments/在庫.csv > 直した在庫.csv && ls attachments" }],
    ["shell", { command: `echo ${DRAWN} | base64 -d > 図.png` }],
    ["read_file", { path: "図.png" }],
    ["share_file", { path: "直した在庫.csv" }],
    "直しました。",
  ];
  const asked: any[] = [];
  const llm = await listen(t, createServer(async (request, response) => {
    if (request.url === "/health") return response.end("{}");
    if (request.url === "/props") return response.end(JSON.stringify({ modalities: { vision: true } }));
    asked.push(JSON.parse((await request.toArray()).join("")).messages);
    const turn = turns.shift()!;
    const delta = typeof turn === "string" ? { content: turn } : { tool_calls: [{ index: 0, id: randomUUID(), function: { name: turn[0], arguments: JSON.stringify(turn[1]) } }] };
    response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] })}\n\n`);
  }));

  const store = await RedisStore.connect(process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379", `test:${randomUUID()}:`);
  const files = new Files(store);
  const plugins = new Map([["home", llamaServer({ url: llm, apiKey: "k", sessions: store, shared: store.shared, file: (id) => files.forModel(id) })]]);
  const models = new ModelCatalog(store, home.config, plugins);
  const toolbox = new Toolbox(home.config, home.tools);
  const worker = new Worker(store, home.config, plugins, { pollMs: 20 }, models, toolbox, files);
  await worker.start();
  t.after(async () => { await worker.drain(); await store.close(); });
  const handle = createApp({ store, config: home.config, models, toolbox, files, allowedHosts: ["localhost"], auth: null });
  const call = (path: string, init?: RequestInit) => handle(new Request(`http://localhost/api/${path}`, init));
  const put = async (name: string, body: string | Uint8Array<ArrayBuffer>) => {
    const id = randomUUID();
    assert.equal((await call(`files/${id}?name=${encodeURIComponent(name)}`, { method: "PUT", body })).status, 201);
    return id;
  };

  assert.equal(((await (await call("bots")).json()) as { placesFiles: boolean }[])[0]!.placesFiles, true);
  const ids = [await put("棚.png", new Uint8Array(Buffer.from(PIXEL, "base64"))), await put("在庫.csv", "品名,数\nりんご,1\n")];
  const threadId = randomUUID();
  await call("threads", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId, botId: "engineer", id: randomUUID(), text: "棚の写真に合わせて直して", files: ids }),
  });
  let detail: ThreadDetail;
  for (const deadline = Date.now() + 20_000; ;) {
    detail = (await (await call(`threads/${threadId}`)).json()) as ThreadDetail;
    if (detail.messages.length === 2 || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const answer = detail.messages.at(-1)!;
  assert.equal(answer.text, "直しました。", JSON.stringify(detail));
  assert.deepEqual(detail.messages[0]!.files?.map(({ name, kind }) => [name, kind]), [["棚.png", "image"], ["在庫.csv", "text"]]);

  const seen = JSON.stringify(asked[0]);
  assert.ok(seen.includes(`data:image/png;base64,${PIXEL}`), "画像がモデルに届いていません");
  assert.match(asked[1].at(-1).content, /^終了コード: 0\n在庫\.csv\n棚\.png$/);

  assert.ok(JSON.stringify(asked[3]).includes(`data:image/png;base64,${DRAWN}`), "作業環境の画像がモデルに届いていません");

  const [shared] = answer.files!;
  assert.equal(shared?.name, "直した在庫.csv");
  const got = await call(`files/${shared!.id}`);
  assert.equal(await got.text(), "品名,数\nりんご,2\n");
  assert.match(got.headers.get("content-disposition")!, /^attachment; /);
  // 会話の記録には、見せた画像の中身を残さない。
  const kept = (await store.loadSession(`llama-server:${(await store.get("threads", threadId))!.resume!.sessionId}`)).join("");
  assert.ok(!kept.includes("base64,"));
});
