import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { PluginContext } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import { idOf } from "../src/client.ts";
import factory from "../src/index.ts";
import { notion } from "../src/plugin.ts";

const DB = "11111111-1111-1111-1111-111111111111";
const PAGE = "22222222-2222-2222-2222-222222222222";
const URL_OF_PAGE = "https://www.notion.so/Kiroku-22222222222222222222222222222222?pvs=4";

const options = (...names: string[]) => ({ options: names.map((name) => ({ name })) });
const SCHEMA = {
  題名: { type: "title", title: {} },
  種類: { type: "select", select: options("構築ログ", "調査") },
  対象: { type: "multi_select", multi_select: options("homelab", "アザゼル") },
  点: { type: "number", number: {} },
  済み: { type: "checkbox", checkbox: {} },
  更新日: { type: "last_edited_time", last_edited_time: {} },
};
const ROW = {
  object: "page", id: PAGE, url: URL_OF_PAGE, last_edited_time: "2027-01-02T00:00:00.000Z", parent: { type: "data_source_id", data_source_id: DB },
  properties: {
    題名: { type: "title", title: [{ plain_text: "作った" }, { plain_text: "記録" }] },
    種類: { type: "select", select: { name: "構築ログ" } },
    対象: { type: "multi_select", multi_select: [{ name: "homelab" }] },
    点: { type: "number", number: null },
  },
};

type Reply = { status?: number; body: unknown; headers?: Record<string, string> };

/** Notion の代わりに、決めた返事を順に返す（最後の 1 つは繰り返す）。受け取った要求を集める。 */
async function serve(t: TestContext, replies: Record<string, Reply | Reply[]>) {
  const seen: { request: string; body: any }[] = [];
  const server = createServer(async (req, res) => {
    const text = (await req.toArray()).join("");
    const request = `${req.method} ${req.url}`;
    assert.equal(req.headers.authorization, "Bearer secret");
    assert.equal(req.headers["notion-version"], "2026-03-11");
    seen.push({ request, body: text && JSON.parse(text) });
    const planned = replies[request] ?? { status: 404, body: { object: "error", code: "object_not_found", message: "Could not find page" } };
    const { status = 200, body, headers } = Array.isArray(planned) ? (planned.length > 1 ? planned.shift()! : planned[0]!) : planned;
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const plugin = notion({ token: "secret", dataSource: DB, api: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  const tool = (name: string) => plugin.tools.find((candidate) => candidate.name === name)!;
  const call = (name: string, input: object) => tool(name).run(tool(name).input.parse(input) as never, { threadId: "t", signal: new AbortController().signal, instructions: async () => [], watch: async () => {}, files: async () => [], share: async () => null, look: () => "" });
  return { seen, tool, call };
}

test("題名で探し、行を並べ、ページを読む", async (t) => {
  const { seen, call } = await serve(t, {
    "POST /v1/search": { body: { results: [ROW, { object: "data_source", id: DB, title: [{ plain_text: "ドキュメント" }], last_edited_time: "2027-01-01T00:00:00.000Z" }] } },
    [`GET /v1/data_sources/${DB}`]: { body: { properties: SCHEMA } },
    [`POST /v1/data_sources/${DB}/query`]: { body: { results: [ROW] } },
    [`GET /v1/pages/${PAGE}`]: { body: ROW },
    [`GET /v1/pages/${PAGE}/markdown`]: { body: { markdown: "あ".repeat(10_001), truncated: false } },
  });
  assert.equal((await call("notion_search", { query: "記録" })).text, `- 作った記録 2027-01-02\n  ${URL_OF_PAGE}\n- ドキュメント（データソース） 2027-01-01\n  ${DB}`);
  const list = await call("notion_list", {});
  assert.match(list.text, /- 種類（select）: 構築ログ、調査\n- 対象（multi_select）: homelab、アザゼル\n- 点（number）\n- 済み（checkbox）\n\n/);
  assert.match(list.text, /- 作った記録 2027-01-02 \[種類=構築ログ、対象=homelab\]/);
  assert.deepEqual(seen.at(-1)?.body.sorts ?? seen.at(-2)?.body.sorts, [{ timestamp: "last_edited_time", direction: "descending" }]);

  const read = await call("notion_read", { page: URL_OF_PAGE });
  assert.match(read.text, /^# 作った記録\n.*\[種類=構築ログ、対象=homelab\]\n\nあ{10000}\n\n（本文は全部で 10001 文字。続きは from に 10000 を渡す）$/);
  assert.equal((await call("notion_read", { page: PAGE, from: 10_000 })).text, "あ");
  assert.equal((await call("notion_read", { page: "記録" })).ok, false);
  assert.match((await call("notion_read", { page: DB })).text, /この接続に見せていない/);
});

test("決めたデータソースにだけページを作り、列の書き間違いは、選べる値を添えて断る", async (t) => {
  const { seen, tool, call } = await serve(t, {
    [`GET /v1/data_sources/${DB}`]: { body: { properties: SCHEMA } },
    "POST /v1/pages": { body: { url: "https://notion.so/new" } },
  });
  const create = (properties: object[]) => call("notion_create", { title: "題", markdown: "# 本文", properties });
  assert.deepEqual(await create([
    { name: "種類", values: ["構築ログ"] }, { name: "対象", values: ["homelab", "アザゼル"] }, { name: "点", values: ["3"] }, { name: "済み", values: ["true"] },
  ]), { ok: true, text: "作りました: https://notion.so/new" });
  assert.deepEqual(seen.at(-1)?.body, {
    parent: { type: "data_source_id", data_source_id: DB },
    properties: {
      種類: { select: { name: "構築ログ" } }, 対象: { multi_select: [{ name: "homelab" }, { name: "アザゼル" }] }, 点: { number: 3 }, 済み: { checkbox: true },
      題名: { title: [{ text: { content: "題" } }] },
    },
    markdown: "# 本文",
  });
  for (const [property, expected] of [
    [{ name: "種類", values: ["日記"] }, /選べるのは 構築ログ、調査/], [{ name: "更新日", values: ["x"] }, /列には書けません/], [{ name: "ない", values: ["x"] }, /種類（select）/],
    [{ name: "種類", values: ["構築ログ", "調査"] }, /1 つだけ/], [{ name: "点", values: ["三"] }, /数を/],
  ] as const) {
    const result = await create([property]);
    assert.equal(result.ok, false);
    assert.match(result.text, expected);
  }
  assert.equal(seen.filter(({ request }) => request === "POST /v1/pages").length, 1);
  assert.equal(tool("notion_create").approval, "ask");
});

test("本文を書き換え、書き足し、列を変える", async (t) => {
  const { seen, tool, call } = await serve(t, {
    [`GET /v1/pages/${PAGE}`]: { body: ROW },
    [`GET /v1/data_sources/${DB}`]: { body: { properties: SCHEMA } },
    [`PATCH /v1/pages/${PAGE}/markdown`]: [{ body: {} }, { body: {} }, { status: 400, body: { code: "validation_error", message: "old_str matches multiple locations" } }],
    [`PATCH /v1/pages/${PAGE}`]: { body: {} },
  });
  const bodies = () => seen.filter(({ request }) => request.startsWith("PATCH")).map(({ body }) => body);
  await call("notion_edit", { page: URL_OF_PAGE, mode: "replace", old: "前", new: "後" });
  await call("notion_edit", { page: PAGE, mode: "append", new: "## 追記" });
  assert.match((await call("notion_edit", { page: PAGE, mode: "replace", old: "a", new: "b" })).text, /multiple locations/);
  assert.equal((await call("notion_set", { page: PAGE, properties: [{ name: "種類", values: ["調査"] }] })).ok, true);
  assert.deepEqual(bodies(), [
    { type: "update_content", update_content: { content_updates: [{ old_str: "前", new_str: "後" }] } },
    { type: "insert_content", insert_content: { content: "## 追記", position: { type: "end" } } },
    { type: "update_content", update_content: { content_updates: [{ old_str: "a", new_str: "b" }] } },
    { properties: { 種類: { select: { name: "調査" } } } },
  ]);
  const edit = tool("notion_edit");
  assert.match(edit.refuse!({ page: PAGE, mode: "replace", new: "x" } as never)!, /old/);
  assert.match(edit.refuse!({ page: "x", mode: "append", new: "x" } as never)!, /ID か URL/);
  assert.equal(edit.refuse!({ page: PAGE, mode: "append", new: "x" } as never), null);
});

test("混んでいれば待ってやり直し、行われたか分からない失敗は例外にする", async (t) => {
  const { seen, call } = await serve(t, {
    "POST /v1/search": [{ status: 429, headers: { "retry-after": "0.01" }, body: { code: "rate_limited" } }, { body: { results: [] } }],
    [`GET /v1/data_sources/${DB}`]: { body: { properties: SCHEMA } },
    "POST /v1/pages": { status: 502, body: {} },
  });
  assert.match((await call("notion_search", { query: "a" })).text, /見つかりませんでした/);
  assert.equal(seen.length, 2);
  await assert.rejects(call("notion_create", { title: "題", markdown: "" }), /502/);
});

test("ID と URL から、ページの ID を取り出す", () => {
  for (const value of [PAGE, PAGE.replaceAll("-", ""), URL_OF_PAGE, `https://app.notion.com/p/${PAGE.replaceAll("-", "")}?v=${DB.replaceAll("-", "")}`]) assert.equal(idOf(value), PAGE, value);
  assert.equal(idOf(`collection://${DB}`), DB);
  for (const value of ["", "作った記録", "https://www.notion.so/"]) assert.equal(idOf(value), null, value);
});

test("鍵は環境変数から読み、設定の書き間違いは断る", () => {
  const context = { env: (name: string) => { assert.equal(name, "NOTION_TOKEN"); return "k"; } } as unknown as PluginContext;
  const guide = factory.create({ dataSource: DB, guide: "記録は 構築ログ に書く" }, context).guide;
  assert.match(guide!, /記録は 構築ログ に書く/);
  for (const settings of [{}, { dataSource: "ドキュメント" }, { dataSource: DB, token: "x" }]) assert.throws(() => factory.create(settings, context), ConfigError);
});
