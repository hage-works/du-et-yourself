import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { ModelRequest } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import factory from "../src/index.ts";
import { llamaServer } from "../src/plugin.ts";

const timing = { connectMs: 200, loadPollMs: 20, loadMs: 1_000, watchMs: 50 };

/** llama-server の代わりに答える。 */
async function serve(t: TestContext, handle: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const request = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  threadId: "t", model: "qwen", systemPrompt: "s", prompt: "p", tools: [], signal: new AbortController().signal, onText: () => {}, ...over,
});
const event = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
const write = (content: string) => event({ choices: [{ delta: { content }, finish_reason: null }] });
const finish = (finish_reason = "stop") => event({ choices: [{ delta: {}, finish_reason }] });

test("考えている間の文は流さず、答えだけを流す。使用量も返す", async (t) => {
  let sent: any;
  let key: string | undefined;
  const url = await serve(t, async (req, res) => {
    if (req.url === "/health") return res.end("{}");
    key = req.headers.authorization;
    let body = "";
    for await (const chunk of req) body += chunk;
    sent = JSON.parse(body);
    res.write(event({ choices: [{ delta: { reasoning_content: "考え中" }, finish_reason: null }] }));
    // 文字と行の途中で切れて届いても読める。
    const bytes = Buffer.from(write("こん") + write("にちは"));
    res.write(bytes.subarray(0, 41));
    await new Promise((resolve) => setTimeout(resolve, 20));
    res.write(bytes.subarray(41));
    res.write(finish());
    res.end(`${event({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } } })}data: [DONE]\n\n`);
  });
  const seen: string[] = [];
  const result = await llamaServer({ url, apiKey: "k", timing }).run(request({ onText: (text) => seen.push(text) }));
  assert.deepEqual(result, {
    kind: "answer", text: "こんにちは", costUsd: null,
    usage: { inputTokens: 6, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 0 },
  });
  assert.deepEqual(seen, ["こん", "にちは"]);
  assert.equal(key, "Bearer k");
  assert.deepEqual(sent.messages.map((m: any) => m.content), ["s", "p"]);
});

test("眠っている機械には、起こし方を返す。動いていないだけのときと区別する", async (t) => {
  // 受け取っても何も返さない。眠っている機械と同じく、時間切れになる。
  const silent = await serve(t, () => {});
  const plugin = llamaServer({ url: silent, apiKey: "k", unreachable: "起こしてください", timing });
  assert.deepEqual(await plugin.check!(), { ready: false, reason: "起こしてください" });
  assert.deepEqual(await plugin.run(request()), { kind: "unavailable", reason: "起こしてください" });
  // 開いた後に閉じた番号には、だれも待ち受けていない。
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const { port } = closed.address() as AddressInfo;
  await new Promise((resolve) => closed.close(resolve));
  const refused = await llamaServer({ url: `http://127.0.0.1:${port}`, apiKey: "k", unreachable: "起こしてください", timing }).check!();
  assert.match(refused.ready ? "" : refused.reason, /機械は起きています/);
});

test("モデルを読み込み終わるまで待つ", async (t) => {
  let asked = 0;
  const url = await serve(t, (req, res) => {
    if (req.url === "/health") return res.writeHead(++asked < 3 ? 503 : 200).end("{}");
    res.end(write("答え") + finish());
  });
  const result = await llamaServer({ url, apiKey: "k", timing }).run(request());
  assert.ok(result.kind === "answer" && asked >= 3);
});

test("答えの途中で機械が眠ったら、待ち続けずに知らせる", async (t) => {
  let asleep = false;
  const url = await serve(t, (req, res) => {
    if (req.url === "/health") return asleep ? undefined : res.end("{}");
    res.write(write("途中"));
    asleep = true;
  });
  const result = await llamaServer({ url, apiKey: "k", unreachable: "起こしてください", timing }).run(request());
  assert.ok(result.kind === "unavailable" && /途中で.*起こしてください/.test(result.reason));
});

test("停止で、答えを待つのをやめる", async (t) => {
  const abort = new AbortController();
  const url = await serve(t, (req, res) => {
    if (req.url === "/health") return res.end("{}");
    res.write(write("途中"));
    setTimeout(() => abort.abort(), 20);
  });
  await assert.rejects(llamaServer({ url, apiKey: "k", timing }).run(request({ signal: abort.signal })));
});

test("鍵が違うとき、途中で切れたとき、長さの上限で切れたときを、答えと区別する", async (t) => {
  let reply = (res: ServerResponse) => void res.writeHead(401).end(JSON.stringify({ error: { message: "Invalid API Key" } }));
  const url = await serve(t, (req, res) => (req.url === "/health" ? void res.end("{}") : reply(res)));
  const run = () => llamaServer({ url, apiKey: "k", timing }).run(request());
  const wrong = await run();
  assert.ok(wrong.kind === "failed" && wrong.reason === "API キーが合いません");
  reply = (res) => void res.end(write("途中"));
  assert.equal((await run()).kind, "failed");
  reply = (res) => void res.end(write("長い") + finish("length"));
  const long = await run();
  assert.ok(long.kind === "answer" && /長さの上限/.test(long.text));
});

test("設定の書き間違いは、始める前に断る", () => {
  const context = { env: () => "k" } as never;
  assert.equal(factory.create({ url: "http://192.0.2.1:18080" }, context).name, "llama-server");
  assert.throws(() => factory.create({ url: "192.0.2.1" }, context), ConfigError);
  assert.throws(() => factory.create({ url: "http://192.0.2.1", key: "x" }, context), ConfigError);
});
