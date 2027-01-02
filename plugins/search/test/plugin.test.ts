import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginContext, SharedState } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import factory from "../src/index.ts";
import { search } from "../src/plugin.ts";
import type { Reader, ReadResult } from "../src/read.ts";
import type { Answer, Found, Provider } from "../src/search.ts";

const FOUND = "https://example.com/a?b=1";
const page = (text: string, links: string[] = []): ReadResult => ({ ok: true, page: { text, links } });

function setup({ found = { ok: true, value: [{ title: "題", url: FOUND, content: " 本文 " }] } as Answer<Found[]>, read = (_url: string): ReadResult => page("本文"), other }: { found?: Answer<Found[]>; read?: (url: string) => ReadResult; other?: NonNullable<Provider["read"]> } = {}) {
  const values = new Map<string, string>();
  const shared = {
    set: async (key: string, value: string) => void values.set(key, value), get: async (key: string) => values.get(key) ?? null,
    increment: async (key: string) => { const next = Number(values.get(key) ?? 0) + 1; values.set(key, String(next)); return next; },
  } as Partial<SharedState> as SharedState;
  const seen: string[] = [];
  const reader: Reader = { read: async (url) => { seen.push(url); return read(url); } };
  const plugin = search({ providers: [{ name: "p", monthly: 100, search: async () => found, ...(other && { read: other }) }], shared, reader });
  const call = (name: string, input: object, { threadId = "t", said = [] as string[] } = {}) => {
    const tool = plugin.tools.find((candidate) => candidate.name === name)!;
    return tool.run(tool.input.parse(input) as never, { threadId, signal: new AbortController().signal, instructions: async () => said, watch: async () => {}, files: async () => [], share: async () => null, look: () => "" });
  };
  return { seen, call };
}

test("検索し、題名と URL と本文の一部を返す", async () => {
  assert.deepEqual(await setup().call("web_search", { query: "天気" }), { ok: true, text: `## 題\n${FOUND}\n本文` });
  assert.match((await setup({ found: { ok: true, value: [] } }).call("web_search", { query: "天気" })).text, /見つかりませんでした/);
});

test("読めるのは、利用者が書いた URL と、検索の結果と、読んだページのリンクだけ", async () => {
  const { seen, call } = setup({ read: () => page("[次](https://example.com/next) と https://example.com/wiki_(a)。", ["https://example.com/link"]) });
  const ok = async (url: string, options?: object) => (await call("web_read", { url }, options)).ok;

  assert.equal(await ok(FOUND), false);
  await call("web_search", { query: "a" });
  assert.equal(await ok(FOUND), true);
  for (const path of ["next", "wiki_(a)", "link"]) assert.equal(await ok(`https://example.com/${path}`), true, path);
  // ほかの会話で見つけた URL は、この会話で見つけたことにならない。
  assert.equal(await ok(FOUND, { threadId: "u" }), false);

  const said = ["これを読んで（https://example.org/x）。", "あと https://example.com/y, よろしく"];
  assert.equal(await ok("https://example.org/x", { said }), true);
  assert.equal(await ok("https://example.com/y", { said }), true);
  // 会話の中身を付けて送る URL と、利用者の URL の途中までのもの。
  const count = seen.length;
  for (const url of [`${FOUND}&secret=1`, "https://example.com/", "https://example.co", "https://example.org/x/y"]) assert.equal(await ok(url, { said }), false, url);
  assert.equal(seen.length, count);
});

test("終わりの / だけが違う URL は、同じページとして読む", async () => {
  const { seen, call } = setup({ read: () => page("本文") });
  const said = ["https://example.com/a と https://example.com/b/ と https://example.com/c?d=e"];
  const ok = async (url: string) => (await call("web_read", { url }, { said })).ok;
  for (const url of ["https://example.com/a/", "https://example.com/b"]) assert.equal(await ok(url), true, url);
  for (const url of ["https://example.com/a//", "https://example.com/c?d=e/"]) assert.equal(await ok(url), false, url);
  assert.deepEqual(seen, ["https://example.com/a/", "https://example.com/b"]);
});

test("長いページは分けて返す。続きを読むときに、ページを読み直さない", async () => {
  const { seen, call } = setup({ read: () => page("あ".repeat(10_000) + "い".repeat(5_000)) });
  const said = [FOUND];
  const first = await call("web_read", { url: FOUND }, { said });
  assert.match(first.text, /^あ{10000}\n\n（全部で 15000 文字。続きは from に 10000 を渡す）$/);
  assert.equal((await call("web_read", { url: FOUND, from: 10_000 }, { said })).text, "い".repeat(5_000));
  assert.equal((await call("web_read", { url: FOUND, from: 15_000 }, { said })).ok, false);
  assert.equal(seen.length, 1);
});

test("記号を長く並べたページで、止まらない", async () => {
  const { call } = setup({ read: () => page(`https://example.com/${".".repeat(390_000)}x`) });
  const start = performance.now();
  await call("web_read", { url: FOUND }, { said: [FOUND] });
  assert.ok(performance.now() - start < 2_000);
});

test("文字のないページだけ、代わりに読んでもらう。断られたページは、ほかの経路で読まない", async () => {
  const asked: string[] = [];
  const read = (url: string): ReadResult => ({ ok: false, reason: url.endsWith("script") ? "empty" : "refused", text: "理由" });
  const { call } = setup({ read, other: async (url) => { asked.push(url); return { ok: true, value: "代わりに読んだ https://example.com/more" }; } });
  const said = ["https://example.com/script https://example.com/no"];
  assert.equal((await call("web_read", { url: "https://example.com/script" }, { said })).text, "代わりに読んだ https://example.com/more");
  assert.deepEqual(await call("web_read", { url: "https://example.com/no" }, { said }), { ok: false, text: "読めませんでした: 理由" });
  assert.deepEqual(asked, ["https://example.com/script"]);
  // 代わりに読める先がないとき。
  assert.equal((await setup({ read }).call("web_read", { url: "https://example.com/script" }, { said })).ok, false);
});

test("検索できない理由を、モデルに分かる文で伝える", async () => {
  for (const [trouble, expected] of [["spent", /今月の検索の枠/], ["busy", /1 分ほど/], ["key", /鍵/], ["failed", /答えません.*\n理由/]] as const) {
    const result = await setup({ found: { ok: false, trouble, detail: "理由" } }).call("web_search", { query: "a" });
    assert.equal(result.ok, false);
    assert.match(result.text, expected);
  }
});

test("鍵は環境変数から読み、知らない設定は断る", () => {
  const keys: string[] = [];
  const context = { env: (name: string) => { keys.push(name); return "k"; }, shared: {} } as unknown as PluginContext;
  assert.equal(factory.create({ providers: [{ name: "keenable", monthly: 100_000 }, { name: "tavily", monthly: 1_000 }] }, context).standsInFor, "web");
  assert.deepEqual(keys, ["KEENABLE_API_KEY", "TAVILY_API_KEY"]);
  for (const settings of [
    {}, { providers: [] }, { providers: [{ name: "tavily" }] }, { providers: [{ name: "tavily", monthly: 0 }] }, { providers: [{ name: "toString", monthly: 1 }] },
    { providers: [{ name: "tavily", monthly: 1, key: "x" }] }, { providers: [{ name: "tavily", monthly: 1 }, { name: "tavily", monthly: 1 }] },
  ]) assert.throws(() => factory.create(settings, context), ConfigError, JSON.stringify(settings));
});
