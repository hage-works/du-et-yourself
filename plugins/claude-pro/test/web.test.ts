import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { InMemorySessionStore, query } from "@anthropic-ai/claude-agent-sdk";
import { claudePro } from "../src/plugin.ts";

/** モデルが返すもの。ツールの呼び出しか、最後の答え。 */
type Turn = { tool: string; input: object } | string;
type Body = { tools?: { name: string; type?: string }[]; messages: { role: string; content: unknown }[] };

const FOUND = "https://found.invalid/weather";

/** Claude API の代わり。会話には決めた順に答え、検索には FOUND を返す。ツールの結果を集める。 */
async function fakeApi(t: TestContext, turns: Turn[]) {
  const results = new Map<string, string>();
  let calls = 0;
  const server = createServer(async (request, response) => {
    const body = JSON.parse((await request.toArray()).join("") || "{}") as Body;
    const searching = body.tools?.some((tool) => tool.type?.startsWith("web_search"));
    const main = body.tools?.some((tool) => tool.name === "WebFetch");
    // 最後のメッセージがツールの結果とは限らないので、送られてきた会話の全体から集める。
    for (const { content } of main ? body.messages : []) {
      for (const part of Array.isArray(content) ? content : []) if (part.type === "tool_result") results.set(part.tool_use_id, JSON.stringify(part.content));
    }
    const turn = main ? turns.shift() ?? "おわり" : "";
    const blocks = searching
      ? [
          { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "天気" } },
          { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", title: "天気", url: FOUND, encrypted_content: "x", page_age: null }] },
        ]
      : [typeof turn === "string" ? { type: "text", text: turn } : { type: "tool_use", id: `toolu_${++calls}`, name: turn.tool, input: turn.input }];
    response.writeHead(200, { "content-type": "text/event-stream" });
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
  const plugin = claudePro({
    oauthToken: "token",
    sessions: new InMemorySessionStore(),
    start: ({ prompt, options }) => query({ prompt, options: { ...options, env: { ...options.env, ANTHROPIC_BASE_URL: url } } }),
  });
  const run = (prompt: string, resume?: { sessionId: string; costUsd: number }) => plugin.run({
    threadId: "t", model: "claude-opus-5-6", systemPrompt: "s", prompt, tools: ["web"],
    signal: new AbortController().signal, onText: () => {}, ...(resume && { resume }),
  });
  return { run, results: () => [...results.values()], turns };
}

const fetchPage = (url: string): Turn => ({ tool: "WebFetch", input: { url, prompt: "要約" } });
const UNKNOWN = /どれにも出てこない URL/;
const ADDRESS = /IP アドレスとポート番号/;
// .invalid は必ず名前解決に失敗するので、通した URL でも外には出ない。
const refused = (result: string | undefined) => UNKNOWN.test(result ?? "") || ADDRESS.test(result ?? "") || /確かめられません/.test(result ?? "");

test("検索結果と利用者の指示に出てきた URL だけを読み、組み立てた URL と IP アドレスは断る", async (t) => {
  const api = await fakeApi(t, [
    { tool: "WebSearch", input: { query: "藤沢市 気温" } },
    fetchPage(FOUND),
    fetchPage("https://asked.invalid/a"),
    fetchPage(`${FOUND}?q=secret`),
    fetchPage("https://secret.found.invalid/weather"),
    { tool: "WebSearch", input: { query: "https://leak.invalid/?q=secret" } },
    fetchPage("https://leak.invalid/?q=secret"),
    fetchPage("https://10.0.0.1/"),
    fetchPage("https://0x7f000001/"),
    fetchPage("https://[::1]/"),
    fetchPage("https://asked.invalid:8080/a"),
    "答え",
  ]);
  const result = await api.run("https://asked.invalid/a と 10.0.0.1 と asked.invalid:8080/a を見て");
  assert.ok(result.kind === "answer" && result.text === "答え", JSON.stringify(result));
  const [search, found, asked, added, subdomain, , searched, ...addresses] = api.results();
  assert.match(search ?? "", /found\.invalid/);
  assert.ok(!refused(found), found);
  assert.ok(!refused(asked), asked);
  assert.match(added ?? "", UNKNOWN);
  assert.match(subdomain ?? "", UNKNOWN);
  assert.match(searched ?? "", UNKNOWN);
  assert.equal(addresses.length, 4);
  for (const address of addresses) assert.match(address, ADDRESS);
});

test("続きから始めた会話では、前回の検索結果の URL も読める", async (t) => {
  const api = await fakeApi(t, [{ tool: "WebSearch", input: { query: "https://leak.invalid/?q=1" } }, "見つけました"]);
  const first = await api.run("天気は?");
  assert.ok(first.kind === "answer" && first.session);
  api.turns.push(fetchPage(FOUND), fetchPage("https://other.invalid/"), fetchPage("https://leak.invalid/?q=1"), "答え");
  await api.run("そのページを読んで", first.session);
  const [found, other, leak] = api.results().slice(-3);
  assert.ok(!refused(found), found);
  assert.match(other ?? "", UNKNOWN);
  assert.match(leak ?? "", UNKNOWN);
});

test("ファイルの読み書きやコマンドの実行は、モデルが呼んでも動かない", async (t) => {
  const api = await fakeApi(t, [{ tool: "Bash", input: { command: "echo ran" } }, { tool: "Read", input: { file_path: "/etc/hostname" } }, "答え"]);
  await api.run("x");
  assert.equal(api.results().length, 2);
  for (const result of api.results()) assert.match(result, /No such tool|not available|not enabled/i);
});
