import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { tavily } from "../src/providers/tavily.ts";
import { Search, type Answer, type Found, type Provider, type Store } from "../src/search.ts";

const signal = new AbortController().signal;
const FOUND: Found[] = [{ title: "題", url: "https://example.com/a", content: "本文" }];

function memory(): Store & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    get: async (key) => values.get(key) ?? null,
    set: async (key, value) => void values.set(key, value),
    increment: async (key) => { const next = Number(values.get(key) ?? 0) + 1; values.set(key, String(next)); return next; },
  };
}

function provider(name: string, monthly: number, answer: () => Answer<Found[]> | Promise<Answer<Found[]>> = () => ({ ok: true, value: FOUND })): Provider & { asked: string[] } {
  const asked: string[] = [];
  return { name, monthly, asked, search: async ({ query }) => { asked.push(query); return answer(); } };
}

test("初めの先に頼み、月の回数を使い切ったら次に頼む。月が替われば戻る", async () => {
  let now = new Date("2027-01-30T00:00:00Z");
  const [first, second] = [provider("first", 2), provider("second", 1)];
  const search = new Search([first, second], memory(), () => now);
  const ask = (query: string) => search.find({ query }, signal);
  for (const query of ["a", "b", "c"]) assert.equal((await ask(query)).ok, true);
  assert.deepEqual(await ask("d"), { ok: false, trouble: "spent" });
  assert.deepEqual([first.asked, second.asked], [["a", "b"], ["c"]]);
  now = new Date("2027-02-01T00:00:00Z");
  assert.equal((await ask("e")).ok, true);
  assert.deepEqual(first.asked, ["a", "b", "e"]);
});

test("答えられなかった先は飛ばす。枠を使い切ったと言われた先には、その月はもう頼まない", async () => {
  let trouble: "spent" | "busy" | "key" = "busy";
  const first = provider("first", 100, () => ({ ok: false, trouble }));
  const thrown = provider("thrown", 100, () => { throw new Error("切れた"); });
  const last = provider("last", 100);
  const search = new Search([first, thrown, last], memory());
  assert.equal((await search.find({ query: "a" }, signal)).ok, true);
  trouble = "spent";
  await search.find({ query: "b" }, signal);
  await search.find({ query: "c" }, signal);
  assert.deepEqual([first.asked, last.asked], [["a", "b"], ["a", "b", "c"]]);
  assert.deepEqual(await new Search([thrown], memory()).find({ query: "a" }, signal), { ok: false, trouble: "failed", detail: "切れた" });
});

test("同じ検索を繰り返しても、回数は減らない", async () => {
  const only = provider("only", 100);
  const search = new Search([only], memory());
  await search.find({ query: "a", site: "example.com" }, signal);
  assert.deepEqual(await search.find({ query: "a", site: "example.com" }, signal), { ok: true, value: FOUND });
  await search.find({ query: "a" }, signal);
  assert.equal(only.asked.length, 2);
});

/** サービスの代わりに、決めた返事をする。 */
async function serve(t: TestContext, reply: (path: string) => { status?: number; body: unknown }) {
  const seen: { path: string; body: any; authorization: string | undefined }[] = [];
  const server = createServer(async (req, res) => {
    seen.push({ path: req.url!, body: JSON.parse((await req.toArray()).join("")), authorization: req.headers.authorization });
    const { status = 200, body } = reply(req.url!);
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, api: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("Tavily に頼み、断りの返事を見分ける", async (t) => {
  let status = 200;
  const { seen, api } = await serve(t, (path) => ({ status, body: path === "/search" ? { results: [{ ...FOUND[0], score: 0.9 }] } : { results: [], failed_results: [{ error: "timeout" }] } }));
  const service = tavily({ apiKey: "secret", monthly: 1, api });
  assert.deepEqual(await service.search({ query: "天気", period: "week", site: "example.com" }, signal), { ok: true, value: FOUND });
  assert.deepEqual(seen, [{ path: "/search", authorization: "Bearer secret", body: { query: "天気", max_results: 8, time_range: "week", include_domains: ["example.com"] } }]);
  assert.deepEqual(await service.read!("https://example.com/", signal), { ok: false, trouble: "failed", detail: "timeout" });
  for (const [code, trouble] of [[432, "spent"], [433, "spent"], [429, "busy"], [401, "key"], [500, "failed"]] as const) {
    status = code;
    assert.equal((await service.search({ query: "a" }, signal) as { trouble: string }).trouble, trouble);
  }
});
