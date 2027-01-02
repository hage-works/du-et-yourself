import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { ConfigError } from "@du-et-yourself/core/settings";
import factory from "../src/index.ts";
import { github } from "../src/plugin.ts";

type Reply = { status?: number; body: unknown };

/** GitHub の代わりに、決めた返事をする。受け取った要求を集める。 */
async function serve(t: TestContext, replies: Record<string, Reply>) {
  const seen: { request: string; body: any; authorization: string | undefined; accept: string | undefined }[] = [];
  const server = createServer(async (req, res) => {
    const text = (await req.toArray()).join("");
    const request = `${req.method} ${req.url}`;
    seen.push({ request, body: text && JSON.parse(text), authorization: req.headers.authorization, accept: req.headers.accept });
    const { status = 200, body } = replies[request] ?? { status: 404, body: { message: "Not Found" } };
    res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain" : "application/json; charset=utf-8" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const plugin = github({ token: "secret", repositories: ["octo/app"], api: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  const tool = (name: string) => plugin.tools.find((candidate) => candidate.name === name)!;
  const call = (name: string, input: object) => tool(name).run(tool(name).input.parse(input) as never, { threadId: "t", signal: new AbortController().signal, instructions: async () => [] });
  return { seen, tool, call };
}

test("許したリポジトリだけを読み、要らない項目を省いて返す", async (t) => {
  const { seen, call } = await serve(t, {
    "GET /repos/Octo/app/pulls?state=open": { body: [{ number: 1, url: "x", diff_url: "x", html_url: "h", user: { login: "hubot", id: 1 }, labels: [], body: null }] },
    "GET /repos/octo/app/pulls/1": { body: "diff --git a b" },
  });
  const list = await call("github_read", { path: "/repos/Octo/app/pulls?state=open" });
  assert.deepEqual(JSON.parse(list.text), [{ number: 1, html_url: "h", user: "hubot" }]);
  assert.deepEqual(await call("github_read", { path: "repos/octo/app/pulls/1", format: "diff" }), { ok: true, text: "diff --git a b" });
  assert.deepEqual(seen.map(({ authorization, accept }) => [authorization, accept]), [
    ["Bearer secret", "application/vnd.github+json"], ["Bearer secret", "application/vnd.github.diff"],
  ]);
  assert.match((await call("github_read", { path: "repos/octo/app/pulls/2" })).text, /404/);

  const count = seen.length;
  for (const path of [
    "repos/octo/other", "user", "repos/octo/app/../other/pulls", "repos/octo/app/%2e%2e/other", "https://example.com/repos/octo/app", "//example.com/repos/octo/app",
    "repos/octo%2Fapp/x", "orgs/octo/repos", "repos/octo/app/../../../user",
  ]) {
    assert.equal((await call("github_read", { path })).ok, false, path);
  }
  assert.equal(seen.length, count);
});

const input = { repository: "octo/app", head: "duet/fix", title: "直す", body: "理由" };

test("PR を作る。許可が要り、許していないリポジトリなら尋ねる前に断る", async (t) => {
  const { seen, tool, call } = await serve(t, {
    "GET /repos/octo/app/pulls?state=open&head=octo%3Aduet%2Ffix": { body: [] },
    "GET /repos/octo/app": { body: { default_branch: "main" } },
    "POST /repos/octo/app/pulls": { status: 201, body: { html_url: "https://github.com/octo/app/pull/7" } },
  });
  const create = tool("create_pull_request");
  assert.equal(create.approval, "ask");
  assert.equal(create.summary?.(input as never), "octo/app に PR「直す」を作る");
  assert.equal(create.refuse?.(input as never), null);
  assert.match(create.refuse?.({ ...input, repository: "octo/other" } as never) ?? "", /使えるのは octo\/app/);
  assert.deepEqual(await call("create_pull_request", input), { ok: true, text: "PR を作りました: https://github.com/octo/app/pull/7" });
  assert.deepEqual(seen.at(-1)?.body, { title: "直す", body: "理由", head: "duet/fix", base: "main", draft: false });
});

test("同じブランチの PR があれば作らない。断られたことと、分からないことを区別する", async (t) => {
  const open = "GET /repos/octo/app/pulls?state=open&head=octo%3Aduet%2Ffix";
  const made = await serve(t, { [open]: { body: [{ html_url: "https://github.com/octo/app/pull/7" }] } });
  assert.match((await made.call("create_pull_request", input)).text, /もうあります.*pull\/7/);
  const denied = await serve(t, { [open]: { body: [] }, "POST /repos/octo/app/pulls": { status: 422, body: { message: "No commits between main and duet/fix" } } });
  const result = await denied.call("create_pull_request", { ...input, base: "main" });
  assert.ok(!result.ok && /No commits/.test(result.text));
  const broken = await serve(t, { [open]: { body: [] }, "POST /repos/octo/app/pulls": { status: 502, body: "" } });
  await assert.rejects(broken.call("create_pull_request", { ...input, base: "main" }), /502/);
});

test("設定の書き間違いは、始める前に断る", () => {
  const context = { env: () => "token" } as never;
  assert.equal(factory.create({ repositories: ["octo/app"] }, context).name, "github");
  for (const settings of [{}, { repositories: [] }, { repositories: ["octo"] }, { repositories: ["octo/.."] }, { repositories: ["octo/app"], token: "x" }]) {
    assert.throws(() => factory.create(settings, context), ConfigError);
  }
});
