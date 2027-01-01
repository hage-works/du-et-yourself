import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginContext, SharedState } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import factory from "../src/index.ts";
import { passwordAuth, safePath } from "../src/plugin.ts";

const PASSWORD = "correct horse & 電池";
const ALICE = { user: { id: "alice", name: "アリス" }, password: PASSWORD };
const BOB = { user: { id: "bob", name: "bob" }, password: "another password" };
const ORIGIN = "http://192.0.2.10";

function memory() {
  const values = new Map<string, string>();
  const shared: SharedState = {
    set: async (key, value) => void values.set(key, value),
    get: async (key) => values.get(key) ?? null,
    delete: async (key) => void values.delete(key),
    increment: async (key) => {
      const next = Number(values.get(key) ?? 0) + 1;
      values.set(key, String(next));
      return next;
    },
  };
  return { values, shared };
}

function form(fields: Record<string, string>, headers: Record<string, string> = {}): Request {
  const body = new URLSearchParams({ username: "alice", ...fields }).toString();
  return new Request(`${ORIGIN}/auth/login`, {
    method: "POST", body,
    headers: { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)), ...headers },
  });
}

const open = (cookie?: string) => new Request(`${ORIGIN}/`, cookie === undefined ? {} : { headers: { cookie } });
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

test("正しいパスワードでログインし、ログアウトするまで開ける。ほかの Pod でも同じ", async () => {
  const { values, shared } = memory();
  const auth = passwordAuth({ accounts: [ALICE, BOB], sessionSeconds: 60, shared });
  const other = passwordAuth({ accounts: [ALICE, BOB], sessionSeconds: 60, shared });
  const response = (await auth.handle(form({ password: PASSWORD, next: "/chat/a-1" })))!;
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/chat/a-1");
  assert.match(response.headers.get("set-cookie")!, /; HttpOnly; SameSite=Lax; Max-Age=60$/);
  const cookie = cookieOf(response);
  assert.deepEqual(await other.authenticate(open(`a=b; ${cookie}`)), ALICE.user);
  // Redis を読まれても、Cookie は作れない。
  assert.ok(![...values.keys()].some((key) => key.includes(cookie.split(".")[1]!)));

  const logout = (await other.handle(new Request(`${ORIGIN}/auth/logout`, { method: "POST", headers: { cookie } })))!;
  assert.match(logout.headers.get("set-cookie")!, /^dey_session=; .*Max-Age=0/);
  assert.equal(await auth.authenticate(open(cookie)), null);
});

test("パスワードを変えると、それまでのログインは無効になる", async () => {
  const { shared } = memory();
  const cookie = cookieOf((await passwordAuth({ accounts: [ALICE, BOB], sessionSeconds: 60, shared }).handle(form({ password: PASSWORD })))!);
  assert.equal(await passwordAuth({ accounts: [{ ...ALICE, password: `${PASSWORD}2` }], sessionSeconds: 60, shared }).authenticate(open(cookie)), null);
});

test("Cookie がない、形が違う、知らない値なら開けない", async () => {
  const auth = passwordAuth({ accounts: [ALICE, BOB], sessionSeconds: 60, ...memory() });
  for (const cookie of [undefined, "", "dey_session=", "dey_session=1", `dey_session=alice.${"a".repeat(43)}`, `dey_session=carol.${"a".repeat(43)}`]) {
    assert.equal(await auth.authenticate(open(cookie)), null, cookie);
  }
});

test("ほかの人のログインにはなれない。外した利用者は開けない", async () => {
  const { shared } = memory();
  const auth = passwordAuth({ accounts: [ALICE, BOB], sessionSeconds: 60, shared });
  const cookie = cookieOf((await auth.handle(form({ username: " Bob ", password: BOB.password })))!);
  assert.deepEqual(await auth.authenticate(open(cookie)), BOB.user);
  assert.equal(await auth.authenticate(open(cookie.replace("bob.", "alice."))), null);
  assert.equal(await passwordAuth({ accounts: [ALICE], sessionSeconds: 60, shared }).authenticate(open(cookie)), null);
  assert.equal((await auth.handle(form({ username: "alice", password: BOB.password })))!.status, 401);
});

test("知らないユーザー名も同じ言葉で断り、入力した名前は画面の一部にならない", async () => {
  const auth = passwordAuth({ accounts: [ALICE], sessionSeconds: 60, ...memory() });
  const page = async (username: string) => (await auth.handle(form({ username, password: "違う" })))!.text();
  const unknown = await page('"><script>');
  assert.ok(!unknown.includes("<script>"));
  assert.ok(unknown.includes("ユーザー名かパスワードが違います。") && (await page("alice")).includes("ユーザー名かパスワードが違います。"));
});

test("間違いが 10 回続くと、正しいパスワードも受け付けない。同時に送っても超えられない", async () => {
  const { values, shared } = memory();
  const auth = passwordAuth({ accounts: [ALICE, BOB], sessionSeconds: 60, shared });
  const statuses = await Promise.all(Array.from({ length: 12 }, async () => (await auth.handle(form({ password: "違う" })))!.status));
  assert.deepEqual(statuses, [...Array(10).fill(401), 429, 429]);
  assert.equal((await auth.handle(form({ password: PASSWORD })))!.status, 429);
  // ほかの利用者は、止められない。
  assert.equal((await auth.handle(form({ username: "bob", password: BOB.password })))!.status, 303);
  values.clear(); // 期限が来た
  assert.equal((await auth.handle(form({ password: "違う" })))!.status, 401);
  assert.equal((await auth.handle(form({ password: PASSWORD })))!.status, 303);
  assert.equal(values.has("login-attempts:alice"), false);
});

test("大きさの分からない、または大きすぎるフォームは読まない", async () => {
  const auth = passwordAuth({ accounts: [ALICE, BOB], sessionSeconds: 60, ...memory() });
  assert.equal((await auth.handle(form({ password: "a".repeat(5000) })))!.status, 413);
  const unknown = form({ password: PASSWORD });
  unknown.headers.delete("content-length");
  assert.equal((await auth.handle(unknown))!.status, 413);
});

test("HTTPS で開いた画面には、HTTPS でだけ送る Cookie を渡す", async () => {
  const auth = passwordAuth({ accounts: [ALICE, BOB], sessionSeconds: 60, ...memory() });
  const response = (await auth.handle(form({ password: PASSWORD }, { origin: "https://duet.example" })))!;
  assert.match(response.headers.get("set-cookie")!, /; Secure$/);
});

test("ログインの後に、ほかのサイトへ移さない", () => {
  assert.equal(safePath("/chat/0193-a"), "/chat/0193-a");
  for (const path of [null, "", "//evil.example", "/\\evil.example", "https://evil.example", "/\t/evil.example", '/"><script>', "/a?b"]) {
    assert.equal(safePath(path), "/", String(path));
  }
});

test("短いパスワードと、正しくない設定は、始める前に断る", () => {
  const create = (settings: object, password = PASSWORD) => {
    const names: string[] = [];
    const env = (name: string) => { names.push(name); return password; };
    factory.create(settings as Record<string, unknown>, { env, shared: memory().shared } as unknown as PluginContext);
    return names;
  };
  assert.deepEqual(create({ users: [{ id: "alice", name: "アリス" }, { id: "bob_2" }] }), ["LOGIN_PASSWORD_ALICE", "LOGIN_PASSWORD_BOB_2"]);
  const users = [{ id: "alice" }];
  assert.throws(() => create({ users }, "short"), ConfigError);
  for (const settings of [
    {}, { users: [] }, { users: ["alice"] }, { users: [{ id: "Alice" }] }, { users: [{ id: "a-b" }] }, { users: [{ id: "alice" }, { id: "alice" }] },
    { users: [{ id: "alice", password: "x" }] }, { users, sessionDays: 0 }, { users, days: 1 },
  ]) assert.throws(() => create(settings), ConfigError, JSON.stringify(settings));
});
