import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { InMemorySessionStore, query } from "@anthropic-ai/claude-agent-sdk";
import { object, string } from "zod";
import type { ModelRequest } from "@du-et-yourself/core/ports";
import { claudePro } from "../src/plugin.ts";

/** モデルが返すもの。ツールの呼び出しか、最後の答え。 */
type Turn = { tool: string; input: object } | string;
type Body = { tools?: { name: string; type?: string }[]; messages: { role: string; content: unknown }[] };

const FOUND = "https://found.invalid/weather";

/** Claude API の代わり。会話には決めた順に答え、検索には FOUND を返す。ツールの結果を集める。 */
async function fakeApi(t: TestContext, turns: Turn[], headers: Record<string, string> = {}, over: Partial<ModelRequest> = {}) {
  const results = new Map<string, string>();
  const conversations: string[] = [];
  let calls = 0;
  const server = createServer(async (request, response) => {
    const body = JSON.parse((await request.toArray()).join("") || "{}") as Body;
    const searching = body.tools?.some((tool) => tool.type?.startsWith("web_search"));
    const main = body.tools?.some((tool) => tool.name === "WebFetch" || tool.name.startsWith("mcp__"));
    // 最後のメッセージがツールの結果とは限らないので、送られてきた会話の全体から集める。
    for (const { content } of main ? body.messages : []) {
      for (const part of Array.isArray(content) ? content : []) if (part.type === "tool_result") results.set(part.tool_use_id, JSON.stringify(part.content));
    }
    if (main) conversations.push(JSON.stringify(body.messages));
    const turn = main ? turns.shift() ?? "おわり" : "";
    const blocks = searching
      ? [
          { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "天気" } },
          { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", title: "天気", url: FOUND, encrypted_content: "x", page_age: null }] },
        ]
      : [typeof turn === "string" ? { type: "text", text: turn } : { type: "tool_use", id: `toolu_${++calls}`, name: turn.tool, input: turn.input }];
    response.writeHead(200, { "content-type": "text/event-stream", ...headers });
    const send = (event: { type: string }) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    const usage = { input_tokens: 1, output_tokens: 1 };
    send({ type: "message_start", message: { id: `msg_${Math.random()}`, type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage } } as never);
    blocks.forEach((block, index) => {
      const empty = block.type === "text" ? { type: "text", text: "" } : "input" in block ? { ...block, input: {} } : block;
      send({ type: "content_block_start", index, content_block: empty } as never);
      if (block.type === "text") send({ type: "content_block_delta", index, delta: { type: "text_delta", text: (block as { text: string }).text } } as never);
      else if ("input" in block) send({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } } as never);
      send({ type: "content_block_stop", index } as never);
    });
    send({ type: "message_delta", delta: { stop_reason: main && typeof turn !== "string" ? "tool_use" : "end_turn", stop_sequence: null }, usage } as never);
    send({ type: "message_stop" });
    response.end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 本物の Claude Code を動かし、API の向き先だけを替える。
  const shared = new Map<string, string>();
  const plugin = claudePro({
    oauthToken: "token",
    shared: { get: async (key) => shared.get(key) ?? null, set: async (key, value) => void shared.set(key, value) },
    sessions: new InMemorySessionStore(),
    start: ({ prompt, options }) => query({ prompt, options: { ...options, env: { ...options.env, ANTHROPIC_BASE_URL: url } } }),
  });
  const run = (prompt: string) => plugin.run({
    threadId: "t", model: "claude-opus-5-6", systemPrompt: "s", prompt, tools: ["web"], functions: [], callTool: async () => ({ ok: true, text: "" }),
    signal: new AbortController().signal, onText: () => {}, ...over,
  });
  return { run, quota: () => plugin.quota!(), results: () => [...results.values()], conversations: () => conversations };
}

const fetchPage = (url: string): Turn => ({ tool: "WebFetch", input: { url, prompt: "要約" } });
const ADDRESS = /IP アドレスとポート番号/;

test("モデルが組み立てた URL も読み、IP アドレスとポート番号を書いた URL は断る", async (t) => {
  const api = await fakeApi(t, [
    { tool: "WebSearch", input: { query: "藤沢市 気温" } },
    // .invalid は必ず名前解決に失敗するので、通した URL でも外には出ない。
    fetchPage(FOUND),
    fetchPage(`${FOUND}/12/30`),
    fetchPage("https://10.0.0.1/"),
    fetchPage("https://0x7f000001/"),
    fetchPage("https://[::1]/"),
    fetchPage("https://found.invalid:8080/"),
    "答え",
  ]);
  const result = await api.run("藤沢市の気温は?");
  assert.ok(result.kind === "answer" && result.text === "答え", JSON.stringify(result));
  const [search, found, built, ...addresses] = api.results();
  assert.match(search ?? "", /found\.invalid/);
  assert.doesNotMatch(found ?? "", /hook error/);
  assert.doesNotMatch(built ?? "", /hook error/);
  assert.equal(addresses.length, 4);
  for (const address of addresses) assert.match(address, ADDRESS);
});

test("ファイルの読み書きやコマンドの実行は、モデルが呼んでも動かない", async (t) => {
  const api = await fakeApi(t, [{ tool: "Bash", input: { command: "echo ran" } }, { tool: "Read", input: { file_path: "/etc/hostname" } }, "答え"]);
  await api.run("x");
  assert.equal(api.results().length, 2);
  for (const result of api.results()) assert.match(result, /No such tool|not available|not enabled/i);
});

test("中心の道具を Claude に使わせ、結果を返す。ほかのツールは動かない", async (t) => {
  const calls: unknown[] = [];
  const api = await fakeApi(t, [
    { tool: "mcp__du__shell", input: { command: "ls" } }, { tool: "Bash", input: { command: "echo ran" } }, { tool: "mcp__du__shell", input: { command: 1 } }, "答え",
  ], {}, {
    tools: [],
    functions: [{ name: "shell", description: "コマンドを動かす", input: object({ command: string() }) }],
    callTool: async (name, input) => { calls.push([name, input]); return { ok: true, text: "README.md" }; },
  });
  const result = await api.run("x");
  assert.ok(result.kind === "answer" && result.text === "答え", JSON.stringify(result));
  assert.deepEqual(calls, [["shell", { command: "ls" }]]);
  const [listed, bash, wrong] = api.results();
  assert.match(listed ?? "", /README\.md/);
  assert.match(bash ?? "", /No such tool|not available|not enabled/i);
  assert.match(wrong ?? "", /command/);
});

// 残りの欄は SDK の型にないので、SDK を上げて届かなくなったら、ここで気づく。
test("本物の Claude Code から、API のヘッダーにある枠の残りを受け取る", async (t) => {
  const fiveHour = Math.floor(Date.now() / 1000) + 3600;
  const week = fiveHour + 86_400;
  const api = await fakeApi(t, ["答え"], {
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-reset": String(fiveHour),
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-5h-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "0.37",
    "anthropic-ratelimit-unified-5h-reset": String(fiveHour),
    "anthropic-ratelimit-unified-7d-status": "allowed",
    "anthropic-ratelimit-unified-7d-utilization": "0.62",
    "anthropic-ratelimit-unified-7d-reset": String(week),
  });
  assert.equal((await api.run("やあ")).kind, "answer");
  assert.deepEqual((await api.quota())?.windows, [
    { label: "5 時間", usedPercent: 37, resetsAt: fiveHour * 1000 },
    { label: "週", usedPercent: 62, resetsAt: week * 1000 },
  ]);
});

test("道具を使っている途中に届いた利用者の言葉を、同じ答えの中で Claude に渡す", async (t) => {
  const said = ["やっぱり赤で", null];
  const api = await fakeApi(t, [{ tool: "mcp__du__shell", input: { command: "ls" } }, { tool: "mcp__du__shell", input: { command: "pwd" } }, "答え"], {}, {
    tools: [],
    functions: [{ name: "shell", description: "コマンドを動かす", input: object({ command: string() }) }],
    incoming: async () => said.shift() ?? null,
  });
  const result = await api.run("塗って");
  assert.ok(result.kind === "answer" && result.text === "答え", JSON.stringify(result));
  const [first, second, third] = api.conversations();
  assert.doesNotMatch(first ?? "", /やっぱり赤で/);
  assert.match(second ?? "", /やっぱり赤で/);
  assert.match(third ?? "", /やっぱり赤で/);
  assert.equal(api.conversations().length, 3);
});
