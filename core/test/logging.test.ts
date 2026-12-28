import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { configureSync, getLogger, type LogRecord, resetSync } from "@logtape/logtape";
import { Worker } from "../src/worker.ts";
import { answer, cleanup, config, connect, model, say, texts, until } from "./helpers.ts";

test("プラグインのログにもタスクの ID が付き、会話の文章は出ない", async (t) => {
  const records: LogRecord[] = [];
  configureSync({
    contextLocalStorage: new AsyncLocalStorage<Record<string, unknown>>(),
    sinks: { memory: (record) => void records.push(record) },
    loggers: [{ category: "du-et-yourself", lowestLevel: "trace", sinks: ["memory"] }, { category: ["logtape", "meta"], sinks: [] }],
  });
  cleanup(t, async () => resetSync());

  const store = await connect(t);
  const worker = new Worker(store, config, model(async () => {
    getLogger(["du-et-yourself", "plugin", "fake"]).info("プラグインから");
    return answer("ひみつの答え");
  }));
  await worker.start();
  cleanup(t, () => worker.drain());

  const threadId = await say(store, "ひみつの指示");
  await until("答え", async () => (await texts(store, threadId, "bot")).length === 1);
  await until("終わりのログ", () => records.some((r) => r.message[0] === "タスクを終えました"));

  const plugin = records.find((r) => r.category.includes("plugin"))!;
  assert.equal(plugin.properties.threadId, threadId);
  assert.equal(typeof plugin.properties.taskId, "string");
  assert.equal(JSON.stringify(records).includes("ひみつ"), false);
});
