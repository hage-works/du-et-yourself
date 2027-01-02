import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { createApp } from "@du-et-yourself/core/http/app";
import { ModelCatalog } from "@du-et-yourself/core/models";
import { RedisStore } from "@du-et-yourself/core/redis/store";
import { Toolbox } from "@du-et-yourself/core/tools";
import type { ThreadDetail } from "@du-et-yourself/core/views";
import { Worker } from "@du-et-yourself/core/worker";
import { llamaServer } from "@du-et-yourself/plugin-llama-server/plugin";
import { listen } from "@du-et-yourself/relay/testing";
import { startHome } from "./home.ts";

type Turn = string | [name: string, input: object];

test("リポジトリを直して push し、PR の許可を待ち、許可されたら PR を作って続ける", async (t) => {
  const home = await startHome(t);
  // 家の LLM の代わりに、決めた順に道具を呼ぶ。受け取った結果を集める。
  const turns: Turn[] = [
    ["shell", { command: "git clone -q https://github.com/octo/app && cd app && node --test --test-reporter=tap" }],
    ["read_file", { path: "app/add.mjs" }],
    ["edit_file", { path: "app/add.mjs", oldText: "a - b", newText: "a + b" }],
    ["shell", { command: "cd app && node --test --test-reporter=tap && git switch -qc duet/fix-add && git commit -qam 足し算を直す && git push -q origin HEAD:main" }],
    ["shell", { command: "cd app && git push -q origin duet/fix-add" }],
    ["create_pull_request", { repository: "octo/app", head: "duet/fix-add", title: "足し算を直す", body: "引いていたので、足すように直した。" }],
    "PR を作る許可を待っています。",
    "PR を作りました。",
  ];
  const outputs: string[] = [];
  const llm = await listen(t, createServer(async (request, response) => {
    if (request.method === "GET") return response.end("{}");
    const { messages } = JSON.parse((await request.toArray()).join(""));
    outputs.push(messages.at(-1).content);
    const turn = turns.shift()!;
    const delta = typeof turn === "string" ? { content: turn } : { tool_calls: [{ index: 0, id: randomUUID(), function: { name: turn[0], arguments: JSON.stringify(turn[1]) } }] };
    response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] })}\n\n`);
  }));

  const store = await RedisStore.connect(process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379", `test:${randomUUID()}:`);
  const plugins = new Map([["home", llamaServer({ url: llm, apiKey: "k", sessions: store, shared: store.shared, file: async () => null })]]);
  const models = new ModelCatalog(store, home.config, plugins);
  const worker = new Worker(store, home.config, plugins, { pollMs: 20 }, models, new Toolbox(home.config, home.tools));
  await worker.start();
  t.after(async () => { await worker.drain(); await store.close(); });
  const handle = createApp({ store, config: home.config, models, allowedHosts: ["localhost"], auth: null });
  const api = async (path: string, input?: object) => (await handle(new Request(`http://localhost/api/${path}`, input && {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  }))).json() as Promise<ThreadDetail>;
  const answered = async (threadId: string, count: number): Promise<ThreadDetail> => {
    for (const deadline = Date.now() + 20_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 50))) {
      const detail = await api(`threads/${threadId}`);
      if (detail.messages.filter((message) => message.role !== "user" && message.role !== "decision").length === count) return detail;
    }
    throw new Error(`答えが返りません: ${outputs.at(-1)}`);
  };

  const threadId = randomUUID();
  await api("threads", { threadId, botId: "engineer", id: randomUUID(), text: "octo/app のテストが失敗するので直して、PR を作って" });
  const asked = await answered(threadId, 1);
  assert.deepEqual(asked.steps.map((step) => `${step.tool}:${step.state}`), [
    "shell:failed", "read_file:done", "edit_file:done", "shell:failed", "shell:done", "create_pull_request:waiting",
  ]);
  assert.match(outputs[1]!, /^終了コード: 1\n[^]*not ok 1 - 足す/);
  assert.match(outputs[4]!, /push できるのは、duet\/ で始まるブランチだけです/);
  assert.deepEqual(home.pulls, []);

  await api(`steps/${asked.steps.at(-1)!.id}/decision`, { decision: "approve" });
  const done = await answered(threadId, 2);
  assert.deepEqual(home.pulls.map(({ title, head, base }) => ({ title, head, base })), [{ title: "足し算を直す", head: "duet/fix-add", base: "main" }]);
  assert.equal(home.shell("git -C octo/app.git show duet/fix-add:add.mjs"), "export const add = (a, b) => a + b;\n");
  assert.equal(home.shell("git -C octo/app.git log --format=%s main"), "初め\n");
  assert.match(outputs.at(-1)!, /許可し、行いました。結果:\nPR を作りました: https:\/\/github\.com\/octo\/app\/pull\/1/);
  assert.deepEqual(done.messages.map((message) => message.text).slice(1), [
    "PR を作る許可を待っています。", "許可しました: octo/app に PR「足し算を直す」を作る", "PR を作りました。",
  ]);
});
