import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { InMemorySessionStore, query } from "@anthropic-ai/claude-agent-sdk";
import type { Effort } from "@du-et-yourself/core/records";
import { claudePro } from "../src/plugin.ts";

/** 本物の Claude Code を動かし、API の代わりに、送られてきた要求を集めて refused のモデルを断る。 */
async function start(t: TestContext, refused: string[] = []) {
  const asked: { model: string; effort: string | undefined }[] = [];
  const server = createServer(async (request, response) => {
    const body = JSON.parse((await request.toArray()).join("") || "{}") as { model?: string; output_config?: { effort?: string } };
    if (body.model === undefined) return void response.writeHead(404).end();
    asked.push({ model: body.model, effort: body.output_config?.effort });
    if (refused.includes(body.model)) {
      response.writeHead(404, { "content-type": "application/json" });
      return void response.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: `model: ${body.model}` } }));
    }
    const usage = { input_tokens: 1, output_tokens: 1 };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "答え" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
      { type: "message_stop" },
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const shared = new Map<string, string>();
  const plugin = claudePro({
    oauthToken: "token",
    shared: { get: async (key) => shared.get(key) ?? null, set: async (key, value) => void shared.set(key, value) },
    sessions: new InMemorySessionStore(),
    file: async () => null,
    start: ({ prompt, options }) => query({ prompt, options: { ...options, env: { ...options.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } } }),
  });
  const run = (model: string, effort?: Effort) => plugin.run({
    threadId: "t", model, ...(effort && { effort }), systemPrompt: "s", prompt: "p", tools: [], functions: [], callTool: async () => ({ ok: true, text: "" }), signal: new AbortController().signal, onText: () => {},
  });
  return { asked, plugin, run };
}

test("選べるモデルのどれにも、選んだエフォートがそのまま届く", async (t) => {
  const { asked, plugin, run } = await start(t);
  for (const [index, { id, efforts }] of plugin.models!.entries()) {
    const effort = efforts[index % efforts.length]!;
    assert.equal((await run(id, effort)).kind, "answer");
    assert.deepEqual(asked.at(-1), { model: id, effort });
  }
});

test("契約で使えないモデルは、別のモデルに替えずに断り、選べないものとして覚える", async (t) => {
  const { asked, plugin, run } = await start(t, ["claude-opus-5-5"]);
  assert.deepEqual(await plugin.refused!(), {});
  const result = await run("claude-opus-5-5", "high");
  assert.ok(result.kind === "unavailable" && /claude-opus-5-5 を使えません/.test(result.reason), JSON.stringify(result));
  assert.deepEqual([...new Set(asked.map(({ model }) => model))], ["claude-opus-5-5"]);
  assert.deepEqual(await plugin.refused!(), { "claude-opus-5-5": "この契約では使えません" });
});
