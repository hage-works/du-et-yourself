import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { createApp } from "@du-et-yourself/core/http/app";
import { ModelCatalog } from "@du-et-yourself/core/models";
import { shortName } from "@du-et-yourself/core/pass";
import type { ModelPlugin, ModelRequest } from "@du-et-yourself/core/ports";
import { RedisStore } from "@du-et-yourself/core/redis/store";
import { Toolbox } from "@du-et-yourself/core/tools";
import { Worker } from "@du-et-yourself/core/worker";
import { startHome } from "./home.ts";

test("チャンネルで頼むと、スレッドが自分の作業場を借りて直し、返した後も続きから PR まで進める", async (t) => {
  const store = await RedisStore.connect(process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379", `test:${randomUUID()}:`);
  const busy = async (threadId: string) => ((await store.viewThreads([threadId]))[0]?.state ?? "idle") !== "idle";
  const home = await startHome(t, { borrowed: true, shared: store.shared, busy });

  const shown: string[] = [];
  const plugin: ModelPlugin = {
    name: "fake", tools: [],
    async run(request: ModelRequest) {
      const call = async (name: string, input: object) => { const { text } = await request.callTool(name, input); shown.push(text); return text; };
      const reply = (text: string) => ({ kind: "answer" as const, text, usage: null, costUsd: null });
      if (request.functions.some(({ name }) => name === "start_thread")) return reply(await call("start_thread", { title: "足し算", note: "octo/app" }));
      const branch = `duet/${shortName(request.threadId)}/fix-add`;
      if (request.prompt.includes("許可し")) return reply("PR を作りました。");
      if (!request.prompt.includes("続けて")) {
        await call("shell", { command: `git clone -q https://github.com/octo/app && cd app && git switch -qc ${branch}` });
        await call("edit_file", { path: "app/add.mjs", oldText: "a - b", newText: "a + b" });
        await call("report", { kind: "question", summary: "push してよいですか？" });
        return reply("直しました。push してよいですか？");
      }
      await call("shell", { command: "cd app && node --test --test-reporter=tap && git commit -qam 足し算を直す && git push -q origin HEAD:duet/fix-add" });
      await call("shell", { command: `cd app && git push -q origin ${branch}` });
      await call("create_pull_request", { repository: "octo/app", head: branch, title: "足し算を直す", body: "足すように直した。" });
      return reply("許可を待ちます。");
    },
  };
  const plugins = new Map([["home", plugin]]);
  const models = new ModelCatalog(store, home.config, plugins);
  const worker = new Worker(store, home.config, plugins, { pollMs: 20 }, models, new Toolbox(home.config, home.tools));
  await worker.start();
  t.after(async () => { await worker.drain(); await store.close(); });
  const handle = createApp({ store, config: home.config, models, allowedHosts: ["localhost"], auth: null });
  const api = async (path: string, input?: object) => (await handle(new Request(`http://localhost/api/${path}`, input && {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  }))).json() as Promise<any>;
  const until = async (what: string, check: () => Promise<boolean>) => {
    for (const deadline = Date.now() + 20_000; !(await check()); await new Promise((resolve) => setTimeout(resolve, 50))) {
      if (Date.now() > deadline) throw new Error(`時間内に起きませんでした: ${what}\n${shown.join("\n---\n")}`);
    }
  };

  const channel = await api("channels", { id: randomUUID(), leadThreadId: randomUUID(), name: "アプリ" });
  await api(`threads/${channel.leadThreadId}/messages`, { id: randomUUID(), text: "足し算が引き算になっているので直して" });
  const log = async () => (await store.listMessages(channel.leadThreadId)).map(({ data }) => `${data.role}:${data.text}`);
  await until("報告", async () => (await log()).includes("report:push してよいですか？"));
  const [thread] = await store.channelThreads(channel.id, 10);
  await until("止まる", async () => !(await busy(thread!.id)));

  // 使っていない間に作業場を返し、次は別の機械になる。
  assert.deepEqual(home.cluster.asked, [`借りる thread-${thread!.id} node`]);
  home.cluster.claims.clear();
  await rm(home.workspace, { recursive: true });

  await api(`threads/${thread!.id}/messages`, { id: randomUUID(), text: "いいよ。続けて" });
  await until("許可待ち", async () => (await store.waitingStep(thread!.id)) !== null && !(await busy(thread!.id)));
  assert.match(shown.at(-3)!, /ok 1 - 足す[^]*push できるのは、duet\/[0-9a-f]{12}\/ で始まるブランチだけです/);
  const asked = (await store.waitingStep(thread!.id))!;
  await api(`steps/${asked.id}/decision`, { decision: "approve" });
  await until("PR", async () => home.pulls.length === 1 && !(await busy(thread!.id)));
  const branch = `duet/${shortName(thread!.id)}/fix-add`;
  assert.equal(home.pulls[0]!.head, branch);
  assert.equal(home.shell(`git -C octo/app.git show ${branch}:add.mjs`), "export const add = (a, b) => a + b;\n");
  assert.equal(home.cluster.asked.length, 2);
});
