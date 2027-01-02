import { randomUUID } from "node:crypto";
import { DEFAULT_FILE_LIMITS } from "../src/files.ts";
import type { TestContext } from "node:test";
import type { Config } from "../src/config.ts";
import type { BackingStore, ModelPlugin, ModelRequest, ModelResult } from "../src/ports.ts";
import type { ModelChoice, StoredRecord } from "../src/records.ts";
import type { ThreadState } from "../src/views.ts";
import { newId } from "../src/id.ts";
import { RedisStore } from "../src/redis/store.ts";

/** 本物の Redis（7.2 以降、appendonly yes）が要る。テストごとに別の接頭辞を使う。 */
export const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379";

const cleanups = new WeakMap<TestContext, (() => Promise<unknown>)[]>();

/** テストの後始末。後に登録したものから順に動かす（Pod を止めてから接続を閉じる）。 */
export function cleanup(t: TestContext, run: () => Promise<unknown>): void {
  const list = cleanups.get(t);
  if (list) return void list.push(run);
  const created = [run];
  cleanups.set(t, created);
  t.after(async () => { for (const next of created.toReversed()) await next(); });
}

export async function connect(t: TestContext, prefix = `test:${randomUUID()}:`): Promise<RedisStore> {
  const store = await RedisStore.connect(REDIS_URL, prefix);
  cleanup(t, () => store.close());
  return store;
}

export const config: Config = {
  models: { fake: { plugin: "claude-pro", model: "fake-model", maxRunsPerDay: 100, settings: {} } },
  bots: [{ id: "bot", name: "Bot", llm: "fake", systemPrompt: "test", tools: ["web"], toolsets: [], maxSteps: 80 }],
  tools: {},
  channels: { lead: "bot", work: "bot" },
  files: DEFAULT_FILE_LIMITS,
  store: { plugin: "none", settings: {} },
  auth: { plugin: "none", settings: {} },
};

export function model(run: (request: ModelRequest) => Promise<ModelResult>): Map<string, ModelPlugin> {
  return new Map([["fake", { name: "fake", tools: ["web"], run }]]);
}

export function answer(text: string, sessionId = "s"): ModelResult {
  return { kind: "answer", text, session: { sessionId, costUsd: 0 }, usage: null, costUsd: null };
}

/** 指示を送る。会話がなければ作る。 */
export async function say(store: RedisStore, text: string, threadId = newId(), id = newId(), choice?: ModelChoice): Promise<string> {
  const now = Date.now();
  const thread = { botId: "bot", title: text, createdAt: now, updatedAt: now };
  await store.submit(threadId, id, [
    ...((await store.get("threads", threadId)) ? [] : [{ table: "threads" as const, id: threadId, data: thread }]),
    { table: "messages", id, data: { threadId, role: "user", text, createdAt: now, ...(choice && { choice }) } },
  ]);
  return threadId;
}

export async function stateOf(store: RedisStore, threadId: string): Promise<ThreadState | undefined> {
  return (await store.viewThreads([threadId]))[0]?.state;
}

export async function texts(store: RedisStore, threadId: string, role: string): Promise<string[]> {
  return (await store.listMessages(threadId)).filter((m) => m.data.role === role).map((m) => m.data.text);
}

export async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`時間内に起きませんでした: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export class MemoryBackingStore implements BackingStore {
  name = "memory";
  limits = { maxBatch: 500, maxCallsPerMinute: 60_000 };
  records: StoredRecord[] = [];
  /** 次の append を失敗させる。"after" は、届いた後に失敗したように見せる。 */
  failNext: "before" | "after" | null = null;

  async append(records: StoredRecord[]): Promise<void> {
    const fail = this.failNext;
    this.failNext = null;
    if (fail === "before") throw new Error("つながりません");
    const known = new Set(this.records.map((r) => `${r.id}:${r.version}`));
    this.records.push(...records.filter((r) => !known.has(`${r.id}:${r.version}`)));
    if (fail === "after") throw new Error("返事が届きません");
  }

  async *load(): AsyncIterable<StoredRecord> {
    yield* this.records;
  }
}
