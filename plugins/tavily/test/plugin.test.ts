import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { PluginContext, SharedState } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import factory from "../src/index.ts";
import { tavily } from "../src/plugin.ts";

/** Tavily の代わりに、決めた返事をする。受け取った要求を集める。 */
async function serve(t: TestContext, reply: (path: string, body: any) => { status?: number; body: unknown }) {
  const seen: { path: string; body: any; authorization: string | undefined }[] = [];
  const server = createServer(async (req, res) => {
    const body = JSON.parse((await req.toArray()).join(""));
    seen.push({ path: req.url!, body, authorization: req.headers.authorization });
    const { status = 200, body: answer } = reply(req.url!, body);
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const values = new Map<string, string>();
  const shared = { set: async (key: string, value: string) => void values.set(key, value), get: async (key: string) => values.get(key) ?? null } as Partial<SharedState> as SharedState;
  const plugin = tavily({ apiKey: "secret", shared, api: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  const call = (name: string, input: object, { threadId = "t", said = [] as string[] } = {}) => {
    const tool = plugin.tools.find((candidate) => candidate.name === name)!;
    return tool.run(tool.input.parse(input) as never, { threadId, signal: new AbortController().signal, instructions: async () => said, watch: async () => {}, files: async () => [], share: async () => null });
  };
  return { seen, call };
}

const page = (raw_content: string) => ({ body: { results: [{ url: "x", raw_content }], failed_results: [] } });
const FOUND = "https://example.com/a?b=1";

test("検索し、題名と URL と本文の一部を返す", async (t) => {
  const { seen, call } = await serve(t, () => ({ body: { results: [{ title: "題", url: FOUND, content: " 本文 ", score: 0.9 }] } }));
  assert.deepEqual(await call("web_search", { query: "天気", period: "week", site: "example.com" }), { ok: true, text: `## 題\n${FOUND}\n本文` });
  assert.deepEqual(seen, [{ path: "/search", authorization: "Bearer secret", body: { query: "天気", max_results: 8, time_range: "week", include_domains: ["example.com"] } }]);
});

test("読めるのは、利用者が書いた URL と、検索の結果と、読んだページのリンクだけ", async (t) => {
  const { seen, call } = await serve(t, (path) => (path === "/search"
    ? { body: { results: [{ title: "題", url: FOUND, content: "" }] } }
    : page("[次](https://example.com/next) と https://example.com/wiki_(a)。")));
  const ok = async (url: string, options?: object) => (await call("web_read", { url }, options)).ok;

  assert.equal(await ok(FOUND), false);
  await call("web_search", { query: "a" });
  assert.equal(await ok(FOUND), true);
  assert.equal(await ok("https://example.com/next"), true);
  assert.equal(await ok("https://example.com/wiki_(a)"), true);
  // ほかの会話で見つけた URL は、この会話で見つけたことにならない。
  assert.equal(await ok(FOUND, { threadId: "u" }), false);

  const said = ["これを読んで（https://example.org/x）。", "あと https://example.com/y, よろしく"];
  assert.equal(await ok("https://example.org/x", { said }), true);
  assert.equal(await ok("https://example.com/y", { said }), true);
  // 会話の中身を付けて送る URL と、利用者の URL の途中までのもの。
  const count = seen.length;
  for (const url of [`${FOUND}&secret=1`, "https://example.com/", "https://example.co", "https://example.org/x/y"]) assert.equal(await ok(url, { said }), false, url);
  for (const url of ["http://192.168.11.1/", "http://x.example:8080/", "file:///etc/passwd", "https://a:b@example.com/", "http://[::1]/", "http://2130706433/"]) {
    assert.equal(await ok(url, { said: [url] }), false, url);
  }
  assert.equal(seen.length, count);
});

test("長いページは分けて返し、続きの読み方を伝える", async (t) => {
  const { call } = await serve(t, () => page("あ".repeat(10_000) + "い".repeat(5_000)));
  const said = [FOUND];
  const first = await call("web_read", { url: FOUND }, { said });
  assert.match(first.text, /^あ{10000}\n\n（全部で 15000 文字。続きは from に 10000 を渡す）$/);
  assert.equal((await call("web_read", { url: FOUND, from: 10_000 }, { said })).text, "い".repeat(5_000));
  assert.equal((await call("web_read", { url: FOUND, from: 15_000 }, { said })).ok, false);
});

test("読めないページと、使い切った枠を、モデルに分かる文で伝える", async (t) => {
  let status = 200;
  const { call } = await serve(t, () => (status === 200 ? { body: { results: [], failed_results: [{ url: FOUND, error: "timeout" }] } } : { status, body: { detail: { error: "x" } } }));
  assert.deepEqual(await call("web_read", { url: FOUND }, { said: [FOUND] }), { ok: false, text: "読めませんでした: timeout" });
  assert.match((await call("web_search", { query: "a" })).text, /見つかりませんでした/);
  for (const [code, expected] of [[432, /今月の検索の枠/], [433, /今月の検索の枠/], [429, /1 分ほど/], [401, /鍵/], [500, /500/]] as const) {
    status = code;
    const result = await call("web_search", { query: "a" });
    assert.equal(result.ok, false);
    assert.match(result.text, expected);
  }
});

test("鍵は環境変数から読み、知らない設定は断る", () => {
  const context = { env: (name: string) => { assert.equal(name, "TAVILY_API_KEY"); return "k"; }, shared: {} } as unknown as PluginContext;
  assert.equal(factory.create({}, context).standsInFor, "web");
  assert.throws(() => factory.create({ key: "x" }, context), ConfigError);
});
