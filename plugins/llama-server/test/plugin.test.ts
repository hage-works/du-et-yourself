import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { object, string } from "zod";
import type { ModelRequest, SessionLog } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import factory from "../src/index.ts";
import { llamaServer } from "../src/plugin.ts";
import { fit } from "../src/transcript.ts";

const timing = { connectMs: 200, loadPollMs: 20, loadMs: 1_000, watchMs: 50 };

/** llama-server の代わりに答える。 */
async function serve(t: TestContext, handle: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const request = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  threadId: "t", model: "qwen", systemPrompt: "s", prompt: "p", tools: [], functions: [], callTool: async () => ({ ok: true, text: "" }), signal: new AbortController().signal, onText: () => {}, ...over,
});
/** 会話の記録を置く場所の代わり。 */
function memory(): SessionLog {
  const logs = new Map<string, string[]>();
  return {
    appendSession: async (key, entries) => void logs.set(key, [...(logs.get(key) ?? []), ...entries.map((entry) => entry.json)]),
    loadSession: async (key) => logs.get(key) ?? [],
  };
}
const shared = { get: async () => null, set: async () => {} };
const file = async () => null;
const event = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
const write = (content: string) => event({ choices: [{ delta: { content }, finish_reason: null }] });
const finish = (finish_reason = "stop") => event({ choices: [{ delta: {}, finish_reason }] });

test("モデルの癖に合わせた指示を、Bot の指示の後に足す", async (t) => {
  const prompts: string[] = [];
  const url = await serve(t, async (req, res) => {
    if (req.method === "GET") return res.end("{}");
    let body = "";
    for await (const chunk of req) body += chunk;
    prompts.push(JSON.parse(body).messages[0].content);
    res.end(write("はい") + finish());
  });
  for (const instructions of [undefined, "日本語だけで書く"]) {
    await llamaServer({ url, apiKey: "k", sessions: memory(), shared, file, timing, ...(instructions && { instructions }) }).run(request());
  }
  assert.deepEqual(prompts, ["s", "s\n\n日本語だけで書く"]);
});

test("考えている間の文は流さず、答えだけを流す。使用量も返す", async (t) => {
  let sent: any;
  let key: string | undefined;
  const url = await serve(t, async (req, res) => {
    if (req.method === "GET") return res.end("{}");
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
  const result = await llamaServer({ url, apiKey: "k", sessions: memory(), shared, file, timing }).run(request({ onText: (text) => seen.push(text) }));
  assert.ok(result.kind === "answer");
  const { session, ...rest } = result;
  assert.equal(session?.costUsd, 0);
  assert.deepEqual(rest, {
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
  const plugin = llamaServer({ url: silent, apiKey: "k", sessions: memory(), shared, file, unreachable: "起こしてください", timing });
  assert.deepEqual(await plugin.check!(), { ready: false, reason: "起こしてください" });
  assert.deepEqual(await plugin.run(request()), { kind: "unavailable", reason: "起こしてください" });
  // 開いた後に閉じた番号には、だれも待ち受けていない。
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const { port } = closed.address() as AddressInfo;
  await new Promise((resolve) => closed.close(resolve));
  const refused = await llamaServer({ url: `http://127.0.0.1:${port}`, apiKey: "k", sessions: memory(), shared, file, unreachable: "起こしてください", timing }).check!();
  assert.match(refused.ready ? "" : refused.reason, /機械は起きています/);
});

test("モデルを読み込み終わるまで待つ", async (t) => {
  let asked = 0;
  const url = await serve(t, (req, res) => {
    if (req.url === "/health") return res.writeHead(++asked < 3 ? 503 : 200).end("{}");
    res.end(write("答え") + finish());
  });
  const result = await llamaServer({ url, apiKey: "k", sessions: memory(), shared, file, timing }).run(request());
  assert.ok(result.kind === "answer" && asked >= 3);
});

test("答えの途中で機械が眠ったら、待ち続けずに知らせる", async (t) => {
  let asleep = false;
  const url = await serve(t, (req, res) => {
    if (req.url === "/health") return asleep ? undefined : res.end("{}");
    res.write(write("途中"));
    asleep = true;
  });
  const result = await llamaServer({ url, apiKey: "k", sessions: memory(), shared, file, unreachable: "起こしてください", timing }).run(request());
  assert.ok(result.kind === "unavailable" && /途中で.*起こしてください/.test(result.reason));
});

test("停止で、答えを待つのをやめる", async (t) => {
  const abort = new AbortController();
  const url = await serve(t, (req, res) => {
    if (req.method === "GET") return res.end("{}");
    res.write(write("途中"));
    setTimeout(() => abort.abort(), 20);
  });
  await assert.rejects(llamaServer({ url, apiKey: "k", sessions: memory(), shared, file, timing }).run(request({ signal: abort.signal })));
});

test("鍵が違うとき、途中で切れたとき、長さの上限で切れたときを、答えと区別する", async (t) => {
  let reply = (res: ServerResponse) => void res.writeHead(401).end(JSON.stringify({ error: { message: "Invalid API Key" } }));
  const url = await serve(t, (req, res) => (req.url === "/health" ? void res.end("{}") : reply(res)));
  const run = () => llamaServer({ url, apiKey: "k", sessions: memory(), shared, file, timing }).run(request());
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

/** 決めた順に返事をする llama-server。受け取った会話を集める。 */
async function script(t: TestContext, turns: (string | { name: string; arguments: string } | { status: number; error: object })[]) {
  const bodies: any[] = [];
  const url = await serve(t, async (req, res) => {
    if (req.method === "GET") return res.end("{}");
    bodies.push(JSON.parse((await req.toArray()).join("")));
    const turn = turns.shift() ?? "おわり";
    if (typeof turn === "string") return res.end((turn && write(turn)) + finish());
    if ("status" in turn) return res.writeHead(turn.status).end(JSON.stringify({ error: turn.error }));
    const call = (part: object) => event({ choices: [{ delta: { tool_calls: [{ index: 0, ...part }] }, finish_reason: null }] });
    const half = Math.ceil(turn.arguments.length / 2);
    res.write(event({ choices: [{ delta: { reasoning_content: "道具を使おう" }, finish_reason: null }] }));
    // 名前と値は、分かれて届く。
    res.write(call({ id: `id${bodies.length}`, type: "function", function: { name: turn.name, arguments: "" } }));
    res.write(call({ function: { arguments: turn.arguments.slice(0, half) } }) + call({ function: { arguments: turn.arguments.slice(half) } }));
    res.end(finish("tool_calls") + event({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
  });
  return { url, bodies };
}

const functions = [{ name: "look", description: "見る", input: object({ text: string().max(60_000).describe("何を") }) }];

test("呼ばれた道具の結果を渡して続け、次の指示では、そのやり取りの続きから始める", async (t) => {
  const { url, bodies } = await script(t, [{ name: "look", arguments: '{"text":"空"}' }, "晴れです", "そうです"]);
  const calls: unknown[] = [];
  const plugin = llamaServer({ url, apiKey: "k", sessions: memory(), shared, file, timing });
  const callTool = async (name: string, input: unknown) => { calls.push([name, input]); return { ok: true, text: "青い" }; };
  const first = await plugin.run(request({ functions, callTool }));
  assert.ok(first.kind === "answer" && first.text === "晴れです" && first.session);
  assert.equal(first.usage?.inputTokens, 100);
  assert.deepEqual(calls, [["look", { text: "空" }]]);
  assert.deepEqual(bodies[0].tools, [{
    type: "function",
    function: {
      name: "look", description: "見る",
      parameters: { type: "object", properties: { text: { type: "string", description: "何を" } }, required: ["text"] },
    },
  }]);
  assert.deepEqual(bodies[1].messages.slice(2), [
    {
      role: "assistant", content: "", reasoning_content: "道具を使おう",
      tool_calls: [{ id: "id1", type: "function", function: { name: "look", arguments: '{"text":"空"}' } }],
    },
    { role: "tool", tool_call_id: "id1", content: "青い" },
  ]);

  const second = await plugin.run(request({ prompt: "本当に?", functions, callTool, resume: first.session }));
  assert.equal(second.kind, "answer");
  assert.deepEqual(bodies[2].messages.map((m: any) => m.role), ["system", "user", "assistant", "tool", "assistant", "user"]);
  const lost = await plugin.run(request({ resume: { sessionId: "ない", costUsd: 0 } }));
  assert.deepEqual(lost, { kind: "forgotten" });
});

test("読めない値で道具を呼んだら、モデルに伝えて直させる。続いたら失敗として終える", async (t) => {
  const callTool = async () => ({ ok: true, text: "青い" });
  const bad = { name: "look", arguments: '{"text": "空' };
  const fixed = await script(t, [bad, { name: "look", arguments: '{"text":"空"}' }, "晴れです"]);
  const result = await llamaServer({ url: fixed.url, apiKey: "k", sessions: memory(), shared, file, timing }).run(request({ functions, callTool }));
  assert.equal(result.kind, "answer");
  assert.match(fixed.bodies[1].messages.at(-1).content, /JSON として読めない/);
  assert.equal(fixed.bodies[1].messages.at(-2).tool_calls[0].function.arguments, "{}");
  const broken = await script(t, [bad, bad, bad]);
  assert.equal((await llamaServer({ url: broken.url, apiKey: "k", sessions: memory(), shared, file, timing }).run(request({ functions, callTool }))).kind, "failed");
});

test("道具を使った後に何も書かずに終えたら、一度だけ答えを頼む", async (t) => {
  const { url, bodies } = await script(t, [{ name: "look", arguments: "{}" }, "", "晴れです"]);
  const result = await llamaServer({ url, apiKey: "k", sessions: memory(), shared, file, timing }).run(request({ functions }));
  assert.ok(result.kind === "answer" && result.text === "晴れです");
  assert.match(bodies[2].messages.at(-1).content, /答えを書いてください/);
});

test("会話が長すぎて断られたら、古い道具の結果を省いて送り直す", async (t) => {
  const look = { name: "look", arguments: "{}" };
  const tooLong = { status: 400, error: { type: "exceed_context_size_error", message: "too long" } };
  const { url, bodies } = await script(t, [look, look, look, look, tooLong, "晴れです"]);
  const callTool = async () => ({ ok: true, text: "あ".repeat(12_000) });
  const result = await llamaServer({ url, apiKey: "k", sessions: memory(), shared, file, timing }).run(request({ functions, callTool }));
  assert.equal(result.kind, "answer");
  const sizes = bodies.at(-1).messages.filter((m: any) => m.role === "tool").map((m: any) => m.content.length);
  assert.ok(sizes[0] < 100 && sizes.at(-1) === 12_000, JSON.stringify(sizes));
});

test("収まらない会話は、古い道具の結果、古いやり取りの順に外す", () => {
  const turn = (n: number) => [
    { role: "user" as const, content: `指示${n}` },
    { role: "assistant" as const, content: "", tool_calls: [{ id: `${n}`, type: "function" as const, function: { name: "look", arguments: "{}" } }] },
    { role: "tool" as const, tool_call_id: `${n}`, content: "x".repeat(1_000) },
    { role: "assistant" as const, content: "y".repeat(500) },
  ];
  const messages = [turn(1), turn(2), turn(3)].flat();
  assert.equal(fit(messages, 10_000), messages);
  const some = fit(messages, 4_500);
  assert.equal(some.length, 12);
  assert.ok(some[2]!.content.length < 100 && some.at(-2)!.content.length === 1_000);
  const few = fit(messages, 1_500);
  assert.deepEqual(few.filter((m) => m.role === "user").map((m) => m.content), ["指示3"]);
});

test("道具を使っている途中に届いた利用者の言葉を、道具の結果のすぐ後に渡す", async (t) => {
  const { url, bodies } = await script(t, [{ name: "look", arguments: '{"text":"壁"}' }, "塗った"]);
  const said = [{ text: "やっぱり赤で", files: [] }];
  const result = await llamaServer({ url, apiKey: "k", sessions: memory(), shared, file, timing }).run(request({ functions, incoming: async () => said.shift() ?? null }));
  assert.ok(result.kind === "answer" && result.text === "塗った");
  assert.deepEqual(bodies[1].messages.slice(-2).map(({ role }: any) => role), ["tool", "user"]);
  assert.equal(bodies[1].messages.at(-1).content, "やっぱり赤で");
});

test("画像を読めるように起動した相手にだけ、画像を渡す。会話には中身を残さず、消えた画像は、見られないと伝える", async (t) => {
  let vision: boolean | null = true;
  const bodies: any[] = [];
  const url = await serve(t, async (req, res) => {
    if (req.url === "/props") return vision === null ? void res.writeHead(503).end() : void res.end(JSON.stringify({ modalities: { vision } }));
    if (req.url === "/health") return res.end("{}");
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(JSON.parse(body).messages);
    const turn = bodies.length === 1 ? event({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "look", arguments: '{"text":"x"}' } }] }, finish_reason: null }] }) : write("見えた");
    res.end(turn + finish());
  });
  const remembered = new Map<string, string>();
  const images = new Map(["一", "二"].map((id) => [id, { id, name: `${id}.png`, kind: "image" as const, type: "image/png", data: `data-${id}` }]));
  const logs = memory();
  const plugin = llamaServer({
    url, apiKey: "k", sessions: logs, timing, file: async (id) => images.get(id) ?? null,
    shared: { get: async (key) => remembered.get(key) ?? null, set: async (key, value) => void remembered.set(key, value) },
  });
  assert.deepEqual(await plugin.reads!(), ["image"]);
  const first = await plugin.run(request({ functions, files: [images.get("一")!], callTool: async () => ({ ok: true, text: "見せます", files: [images.get("二")!, { ...images.get("二")!, id: "作業", data: "data-作業" }] }) }));
  assert.ok(first.kind === "answer" && first.session);
  const urls = (messages: any[]) => messages.flatMap(({ content }) => (Array.isArray(content) ? content : [])).flatMap(({ image_url }) => image_url?.url ?? []);
  assert.deepEqual(bodies.map(urls), [["data:image/png;base64,data-一"], ["data:image/png;base64,data-一", "data:image/png;base64,data-二", "data:image/png;base64,data-作業"]]);
  assert.deepEqual(bodies[1].slice(-2).map(({ role }: any) => role), ["tool", "user"]);
  const kept = (await logs.loadSession(`llama-server:${first.session.sessionId}`)).join("");
  assert.ok(kept.includes("dey-file:一") && !kept.includes("data-"));

  images.delete("一");
  await plugin.run(request({ functions, resume: first.session }));
  assert.deepEqual(urls(bodies[2]), ["data:image/png;base64,data-二"]);
  // 会話に付いていないもの（作業環境のファイル）も、続きの会話には残らない。
  assert.equal(JSON.stringify(bodies[2]).match(/いまは見られません/g)?.length, 2);

  // 眠っている間は、最後に確かめた値を使う。
  vision = null;
  assert.deepEqual(await plugin.reads!(), ["image"]);
  vision = false;
  assert.deepEqual(await plugin.reads!(), []);
  await plugin.run(request({ functions, resume: first.session }));
  assert.deepEqual(urls(bodies[3]), []);
});
