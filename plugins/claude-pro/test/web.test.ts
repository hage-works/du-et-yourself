import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { crc32, deflateSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import { InMemorySessionStore, query } from "@anthropic-ai/claude-agent-sdk";
import { object, string } from "zod";
import type { ModelFile, ModelRequest } from "@du-et-yourself/core/ports";
import { claudePro } from "../src/plugin.ts";

/** モデルが返すもの。ツールの呼び出しか、最後の答え。 */
type Turn = { tool: string; input: object } | string;
type Body = { tools?: { name: string; type?: string }[]; messages: { role: string; content: unknown }[] };

const FOUND = "https://found.invalid/weather";

/** Claude API の代わり。会話には決めた順に答え、検索には FOUND を返す。ツールの結果を集める。 */
async function fakeApi(t: TestContext, turns: Turn[], headers: Record<string, string> = {}, over: Partial<ModelRequest> = {}, files: ModelFile[] = []) {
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
  const sessions = new InMemorySessionStore();
  const saved: string[] = [];
  const plugin = claudePro({
    oauthToken: "token",
    shared: { get: async (key) => shared.get(key) ?? null, set: async (key, value) => void shared.set(key, value) },
    sessions: {
      append: async (key, entries) => {
        saved.push(JSON.stringify(entries));
        await sessions.append(key, entries);
      },
      load: (key) => sessions.load(key),
    },
    file: async (id) => files.find((file) => file.id === id) ?? null,
    start: ({ prompt, options }) => query({ prompt, options: { ...options, env: { ...options.env, ANTHROPIC_BASE_URL: url } } }),
  });
  const run = (prompt: string, more: Partial<ModelRequest> = {}) => plugin.run({
    threadId: "t", model: "claude-opus-5-6", systemPrompt: "s", prompt, tools: ["web"], functions: [], callTool: async () => ({ ok: true, text: "" }),
    signal: new AbortController().signal, onText: () => {}, ...over, ...more,
  });
  return { run, saved: () => saved.join("\n"), quota: () => plugin.quota!(), results: () => [...results.values()], conversations: () => conversations };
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
  const said = [{ text: "やっぱり赤で", files: [] }, null];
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

/** 中身が乱れた、圧縮の利かない PNG。 */
function png(width: number, height: number): string {
  const rows = Buffer.alloc(height * (width * 3 + 1));
  for (let i = 0, x = 7; i < rows.length; i++) rows[i] = i % (width * 3 + 1) === 0 ? 0 : (x = (x * 1_103_515_245 + 12_345) & 0x7fffffff) >> 16;
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

test("画像と PDF を見せる。セッションの記録には中身を残さず、続きから始めるときに入れ直す。消したものは、消えたと伝える", async (t) => {
  const image: ModelFile = { id: "11111111-1111-4111-8111-111111111111", name: "画面.png", kind: "image", type: "image/png", data: png(40, 30) };
  const wide: ModelFile = { id: "22222222-2222-4222-8222-222222222222", name: "大きな図.png", kind: "image", type: "image/png", data: png(1_400, 1_100) };
  const pdf: ModelFile = { id: "33333333-3333-4333-8333-333333333333", name: "資料.pdf", kind: "pdf", type: "application/pdf", data: Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF").toString("base64") };
  const files = [image, wide, pdf];
  const outputs = [[wide], [pdf], []].map((files) => ({ ok: true, text: "この後に見せます", files }));
  let called = 0;
  const read = { tool: "mcp__du__read_attachment", input: { command: "x" } };
  const api = await fakeApi(t, [read, read, read, "見えた", "続き", "もう一度"], {}, {
    tools: [], functions: [{ name: "read_attachment", description: "読む", input: object({ command: string() }) }], callTool: async () => {
      // 番を切り上げた後の道具に時間がかかっても、途中で閉じない。
      if (called++ === 2) await new Promise((resolve) => setTimeout(resolve, 1_500));
      return outputs.shift()!;
    },
  }, files);
  const first = await api.run("これは何?", { files: [image] });
  assert.ok(first.kind === "answer" && first.text === "見えた", JSON.stringify(first));
  // PDF を渡すために番を切り上げた後も、道具を使える。
  assert.equal(called, 3);
  assert.equal(first.usage!.outputTokens, 4);
  const [one, two, three] = api.conversations();
  const has = (conversation: string | undefined) => files.map(({ data }) => conversation!.includes(data));
  assert.deepEqual([has(one), has(two), has(three)], [[true, false, false], [true, true, false], [true, true, true]]);
  assert.match(one!, /画面\.png[^]*これは何\?/);

  assert.deepEqual(has(api.saved()), [false, false, false]);
  assert.ok(api.saved().length < 100_000, `記録が大きすぎます: ${api.saved().length}`);
  const second = await api.run("続けて", { resume: first.session! });
  assert.ok(second.kind === "answer" && second.text === "続き", JSON.stringify(second));
  assert.deepEqual(has(api.conversations()[4]), [true, true, true]);

  files.splice(0, 2);
  await api.run("dey-file:33333333-3333-4333-8333-333333333333", { resume: first.session! });
  const last = api.conversations()[5]!;
  assert.ok(!last.includes(image.data) && !last.includes(wide.data) && last.includes(pdf.data));
  assert.match(last, /もうありません/);
  assert.match(last, /"dey-file:33333333/);
});
