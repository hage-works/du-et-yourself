import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { InMemorySessionStore, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { runSessionStoreConformance } from "@anthropic-ai/claude-agent-sdk/testing";
import { claudePro } from "../src/plugin.ts";
import { RedisSessionStore } from "../src/session-store.ts";
import type { Tool } from "@du-et-yourself/core/ports";
import { RedisStore } from "@du-et-yourself/core/redis/store";

const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379";

const stores: RedisStore[] = [];
runSessionStoreConformance(async () => {
  const store = await RedisStore.connect(REDIS_URL, `test:${randomUUID()}:`);
  stores.push(store);
  return new RedisSessionStore(store);
}, { test });
test.after(() => Promise.all(stores.map((store) => store.close())));

const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const success = { type: "result", subtype: "success", is_error: false, result: "答え", session_id: "s1", total_cost_usd: 0.5, usage };

function memory() {
  const values = new Map<string, string>();
  return {
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string): Promise<void> => void values.set(key, value),
  };
}

/** Claude Code の代わりに、決めたメッセージを返す。 */
async function run(messages: object[], request: { resume?: { sessionId: string; costUsd: number }; end?: Error; tools?: Tool[]; shared?: ReturnType<typeof memory> } = {}) {
  let options: Options | undefined;
  const seen: string[] = [];
  const plugin = claudePro({
    oauthToken: "token",
    shared: request.shared ?? memory(),
    sessions: new InMemorySessionStore(),
    file: async () => null,
    start: async function* (params) {
      options = params.options;
      yield* messages as SDKMessage[];
      if (request.end) throw request.end;
    },
  });
  const result = await plugin.run({
    threadId: "t", model: "m", systemPrompt: "s", prompt: "p", tools: request.tools ?? [], functions: [], callTool: async () => ({ ok: true, text: "" }), signal: new AbortController().signal,
    onText: (text) => seen.push(text), ...(request.resume && { resume: request.resume }),
  });
  return { result, options: options!, seen, quota: await plugin.quota!() };
}

test("途中経過を流し、答えと使用量を返す", async () => {
  const delta = { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "答" } } };
  const { result, seen } = await run([delta, success]);
  assert.deepEqual(seen, ["答"]);
  assert.deepEqual(result, {
    kind: "answer", text: "答え", session: { sessionId: "s1", costUsd: 0.5 }, costUsd: 0.5,
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
});

test("道具を持たない Bot に、組み込みのツールと API キーを渡さない", async (t: TestContext) => {
  process.env.ANTHROPIC_API_KEY = "should-not-leak";
  t.after(() => { delete process.env.ANTHROPIC_API_KEY; });
  const { options } = await run([success]);
  assert.deepEqual(options.tools, []);
  assert.equal(options.systemPrompt, "s");
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.env?.ANTHROPIC_API_KEY, undefined);
  assert.equal(options.env?.CLAUDE_CODE_OAUTH_TOKEN, "token");
});

test("コンテナのタイムゾーンを Claude Code に渡す", async (t: TestContext) => {
  const before = process.env.TZ;
  t.after(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
  process.env.TZ = "Asia/Tokyo";
  assert.equal((await run([success])).options.env?.TZ, "Asia/Tokyo");
});

test("続きから始めたときは、前回までの累計を金額から引く", async () => {
  const { result, options } = await run([success], { resume: { sessionId: "s1", costUsd: 0.3 } });
  assert.equal(options.resume, "s1");
  assert.equal(options.sessionId, undefined);
  assert.ok(result.kind === "answer" && Math.abs(result.costUsd! - 0.2) < 1e-9);
});

test("セッションの写しが欠けたら、続きには使わない", async () => {
  const { result } = await run([{ type: "system", subtype: "mirror_error" }, success]);
  assert.ok(result.kind === "answer" && result.session === undefined);
});

test("利用枠を使い切ったら、戻る時刻を返す", async () => {
  const limit = { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1_800_000_000 } };
  const failed = { ...success, is_error: true, result: "limit" };
  assert.deepEqual((await run([limit, failed], { end: new Error("exit 1") })).result, { kind: "limited", resetsAt: 1_800_000_000_000 });
});

test("認証の失敗などは、理由を付けて失敗にする", async () => {
  const { result } = await run([{ ...success, is_error: true, result: "Not logged in" }], { end: new Error("exit 1") });
  assert.ok(result.kind === "failed" && result.reason === "Not logged in");
});

test("web を持つ Bot には、検索とページの読み取りだけを渡す", async () => {
  const { options } = await run([success], { tools: ["web"] });
  assert.deepEqual(options.tools, ["WebSearch", "WebFetch"]);
  assert.deepEqual(options.allowedTools, options.tools);
  assert.equal(options.permissionMode, "dontAsk");
  assert.match(String(options.systemPrompt), /^s\n\nWeb の調べ方/);
});

test("道具を使う前と後の文章を、改行で分けて流す", async () => {
  const event = (event: object) => ({ type: "stream_event", parent_tool_use_id: null, event });
  const write = (text: string) => [
    event({ type: "content_block_start", content_block: { type: "text", text: "" } }),
    event({ type: "content_block_delta", delta: { type: "text_delta", text } }),
  ];
  const tool = event({ type: "content_block_start", content_block: { type: "tool_use", name: "WebSearch" } });
  const { seen } = await run([...write("調べます。"), tool, ...write("晴れです。"), success], { tools: ["web"] });
  assert.equal(seen.join(""), "調べます。\n\n晴れです。");
});

const limitEvent = (rate_limit_info: object) => ({ type: "rate_limit_event", rate_limit_info });

test("返事に付いてきた枠の残りを覚える", async () => {
  const shared = memory();
  const { quota } = await run([limitEvent({
    status: "allowed", rateLimitType: "five_hour", resetsAt: 1_800_000_000, overageStatus: "rejected", overageDisabledReason: "out_of_credits",
    unifiedWindows: {
      five_hour: { utilization: 0.37, resetsAt: 1_800_000_000, status: "allowed" },
      seven_day: { utilization: 0.62, resetsAt: 1_800_400_000, status: "allowed" },
    },
  }), success], { shared });
  assert.deepEqual(quota?.windows, [
    { label: "5 時間", usedPercent: 37, resetsAt: 1_800_000_000_000 },
    { label: "週", usedPercent: 62, resetsAt: 1_800_400_000_000 },
  ]);
  assert.deepEqual(quota?.credits, { remaining: null, note: "残っていません" });
  // 枠の知らせがない返事では、前の値を消さない。
  assert.deepEqual((await run([success], { shared })).quota, quota);
});

test("届かない値は、推測で埋めない", async () => {
  assert.equal((await run([success])).quota, null);
  const { quota } = await run([limitEvent({ status: "allowed", rateLimitType: "seven_day", unifiedWindows: "?" }), success]);
  assert.deepEqual(quota?.windows, [{ label: "週", usedPercent: null, resetsAt: null }]);
  assert.equal(quota?.credits, null);
});

test("枠の残りを置けなくても、答えは返す", async () => {
  const shared = { ...memory(), set: async () => { throw new Error("Redis につながりません"); } };
  const { result } = await run([limitEvent({ status: "allowed", rateLimitType: "five_hour", utilization: 0.1 }), success], { shared });
  assert.equal(result.kind, "answer");
});
