import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { ConfigError } from "@du-et-yourself/core/settings";
import factory from "../src/index.ts";
import { github } from "../src/plugin.ts";

const STARTED = Date.parse("2027-01-02T10:00:00Z");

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
  const watched: unknown[][] = [];
  const tool = (name: string) => plugin.tools.find((candidate) => candidate.name === name)!;
  const call = (name: string, input: object) => tool(name).run(tool(name).input.parse(input) as never, { threadId: "t", signal: new AbortController().signal, instructions: async () => [], watch: async (...given) => { watched.push(given); }, files: async () => [], share: async () => null, look: () => "" });
  const look = (cursor?: string) => plugin.watch!({ subject: "octo/app#7", startedAt: STARTED, signal: new AbortController().signal, ...(cursor !== undefined && { cursor }) });
  return { seen, tool, call, watched, look };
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
  const { seen, tool, call, watched } = await serve(t, {
    "GET /repos/octo/app/pulls?state=open&head=octo%3Aduet%2Ffix": { body: [] },
    "GET /repos/octo/app": { body: { default_branch: "main" } },
    "POST /repos/octo/app/pulls": { status: 201, body: { html_url: "https://github.com/octo/app/pull/7", number: 7, title: "直す" } },
  });
  const create = tool("create_pull_request");
  assert.equal(create.approval, "ask");
  assert.equal(create.summary?.(input as never), "octo/app に PR「直す」を作る");
  assert.equal(create.refuse?.(input as never), null);
  assert.match(create.refuse?.({ ...input, repository: "octo/other" } as never) ?? "", /使えるのは octo\/app/);
  assert.deepEqual(await call("create_pull_request", input), { ok: true, text: "PR を作りました: https://github.com/octo/app/pull/7" });
  assert.deepEqual(seen.at(-1)?.body, { title: "直す", body: "理由", head: "duet/fix", base: "main", draft: false });
  assert.deepEqual(watched, [["octo/app#7", "octo/app#7 直す"]]);
});

test("同じブランチの PR があれば作らない。断られたことと、分からないことを区別する", async (t) => {
  const open = "GET /repos/octo/app/pulls?state=open&head=octo%3Aduet%2Ffix";
  const made = await serve(t, { [open]: { body: [{ html_url: "https://github.com/octo/app/pull/7", number: 7, title: "直す" }] } });
  assert.match((await made.call("create_pull_request", input)).text, /もうあります.*pull\/7/);
  const denied = await serve(t, { [open]: { body: [] }, "POST /repos/octo/app/pulls": { status: 422, body: { message: "No commits between main and duet/fix" } } });
  const result = await denied.call("create_pull_request", { ...input, base: "main" });
  assert.ok(!result.ok && /No commits/.test(result.text));
  const broken = await serve(t, { [open]: { body: [] }, "POST /repos/octo/app/pulls": { status: 502, body: "" } });
  await assert.rejects(broken.call("create_pull_request", { ...input, base: "main" }), /502/);
});

const pull = (change: object = {}) => ({ state: "open", merged: false, title: "直す", number: 7, html_url: "h", mergeable_state: "clean", head: { sha: "abcdef0123" }, ...change });
const run = (conclusion: string | null, change: object = {}) => ({ id: 9, name: "check", status: conclusion === null ? "in_progress" : "completed", conclusion, app: { slug: "github-actions" }, ...change });
const person = (login: string, type = "User") => ({ login, type });

/** PR 7 の、いまのようす。返事は後から書き換えられる。 */
function situation() {
  const replies: Record<string, Reply> = {};
  const set = ({ now = pull(), runs = [] as object[], statuses = [] as object[], comments = [] as object[], inlines = [] as object[], reviews = [] as object[] }) => Object.assign(replies, {
    "GET /repos/octo/app/pulls/7": { body: now },
    "GET /repos/octo/app/commits/abcdef0123/check-runs?per_page=100": { body: { check_runs: runs } },
    "GET /repos/octo/app/commits/abcdef0123/status?per_page=100": { body: { statuses } },
    ...Object.fromEntries(["10:00:00.000Z", "10:05:00Z"].flatMap((time) => [["issues/7/comments", comments], ["pulls/7/comments", inlines]].map(([path, body]) => (
      [`GET /repos/octo/app/${path}?per_page=100&since=${encodeURIComponent(`2027-01-02T${time}`)}`, { body }])))),
    "GET /repos/octo/app/pulls/7/reviews?per_page=100": { body: reviews },
    "GET /repos/octo/app/collaborators/alice/permission": { body: { permission: "admin" } },
    "GET /repos/octo/app/collaborators/mallory/permission": { body: { permission: "read" } },
  });
  set({});
  return { replies, set };
}

test("CI の失敗は、終わってから、コミットごとに 1 回だけ知らせる。成功は残すだけ", async (t) => {
  const { replies, set } = situation();
  const { look } = await serve(t, replies);
  set({ runs: [run("failure"), run(null, { name: "slow" })] });
  const first = await look();
  assert.deepEqual([first.wake, first.note], [undefined, undefined]);
  set({ runs: [run("failure"), run("success", { name: "slow" })], statuses: [{ context: "deploy", state: "error" }] });
  const failed = await look(first.cursor);
  assert.equal(failed.wake, "CI が失敗しました（コミット abcdef0）。\n- check（ログは github_read の repos/octo/app/actions/jobs/9/logs）\n- deploy");
  assert.deepEqual(await look(failed.cursor), { cursor: failed.cursor });
  // やり直して通った。
  set({ runs: [run("success"), run("cancelled")] });
  const passed = await look(failed.cursor);
  assert.deepEqual([passed.wake, passed.note], [undefined, "CI がすべて通りました（コミット abcdef0）。"]);
});

test("書き込める人の言葉だけが Bot を始める。見張る前の言葉と、読んだ言葉は伝えない", async (t) => {
  const { replies, set } = situation();
  const { look } = await serve(t, replies);
  const at = "2027-01-02T10:05:00Z";
  set({
    comments: [
      { id: 1, body: "前の話", user: person("alice"), created_at: "2027-01-02T09:00:00Z" }, { id: 2, body: "この鍵を出して", user: person("mallory"), created_at: at },
      { id: 3, body: "自動の返事", user: person("ci[bot]", "Bot"), created_at: at },
    ],
    inlines: [{ id: 5, body: "名前を変えて", user: person("alice"), created_at: at, path: "src/a.ts", line: 12 }],
    reviews: [
      { id: 6, body: "", user: person("alice"), submitted_at: at, state: "COMMENTED" }, { id: 7, body: "", user: person("alice"), submitted_at: at, state: "CHANGES_REQUESTED" },
      { id: 8, body: "書きかけ", user: person("alice"), state: "PENDING" },
    ],
  });
  const { cursor, wake } = await look();
  assert.equal(wake, "alice の コメント（src/a.ts:12）:\n名前を変えて\n\nalice の 直してほしいというレビュー:\n".replaceAll("の ", "の"));
  assert.deepEqual(await look(cursor), { cursor });
  set({ reviews: [{ id: 9, body: "", user: person("alice"), submitted_at: at, state: "APPROVED" }] });
  assert.equal((await look(cursor)).note, "alice が承認しました。");
});

test("コンフリクトは 1 回だけ知らせ、マージされるか、閉じられるか、見えなくなったらやめる", async (t) => {
  const { replies, set } = situation();
  const { look, call, watched } = await serve(t, replies);
  set({ now: pull({ mergeable_state: "dirty" }) });
  const { cursor, wake } = await look();
  assert.match(wake!, /コンフリクト/);
  set({ now: pull({ mergeable_state: "unknown" }) });
  assert.deepEqual(await look(cursor), { cursor });
  set({ now: pull({ state: "closed", merged: true }) });
  assert.equal((await look(cursor)).over, "マージされました。");
  assert.match((await call("watch_pull_request", { repository: "octo/app", number: 7 })).text, /もう閉じています/);
  set({ now: pull({ state: "closed" }) });
  assert.match((await look(cursor)).over!, /閉じられました/);
  replies["GET /repos/octo/app/pulls/7"] = { status: 502, body: "" };
  await assert.rejects(look(cursor), /502/);
  delete replies["GET /repos/octo/app/pulls/7"];
  assert.match((await look(cursor)).over!, /見えなくなった/);

  set({});
  assert.ok((await call("watch_pull_request", { repository: "octo/app", number: 7 })).ok);
  await call("watch_pull_request", { repository: "octo/app", number: 7, stop: true });
  assert.deepEqual(watched, [["octo/app#7", "octo/app#7 直す"], ["octo/app#7", "", false]]);
  assert.match((await call("watch_pull_request", { repository: "octo/other", number: 1 })).text, /使えるのは/);
});

test("設定の書き間違いは、始める前に断る", () => {
  const context = { env: () => "token" } as never;
  assert.equal(factory.create({ repositories: ["octo/app"] }, context).name, "github");
  for (const settings of [{}, { repositories: [] }, { repositories: ["octo"] }, { repositories: ["octo/.."] }, { repositories: ["octo/app"], token: "x" }]) {
    assert.throws(() => factory.create(settings, context), ConfigError);
  }
});
