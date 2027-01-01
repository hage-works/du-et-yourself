import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginContext, SharedState } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import factory from "../src/index.ts";
import { passwordAuth, safePath } from "../src/plugin.ts";

const PASSWORD = "correct horse & 電池";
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
  const body = new URLSearchParams(fields).toString();
  return new Request(`${ORIGIN}/auth/login`, {
    method: "POST", body,
    headers: { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)), ...headers },
  });
}

const open = (cookie?: string) => new Request(`${ORIGIN}/`, cookie === undefined ? {} : { headers: { cookie } });
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

test("正しいパスワードでログインし、ログアウトするまで開ける。ほかの Pod でも同じ", async () => {
  const { values, shared } = memory();
  const auth = passwordAuth({ password: PASSWORD, sessionSeconds: 60, shared });
  const other = passwordAuth({ password: PASSWORD, sessionSeconds: 60, shared });
  const response = (await auth.handle(form({ password: PASSWORD, next: "/chat/a-1" })))!;
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/chat/a-1");
  assert.match(response.headers.get("set-cookie")!, /; HttpOnly; SameSite=Lax; Max-Age=60$/);
  const cookie = cookieOf(response);
  assert.equal(await other.isAuthenticated(open(`a=b; ${cookie}`)), true);
  // Redis を読まれても、Cookie は作れない。
  assert.ok(![...values.keys()].some((key) => key.includes(cookie.split("=")[1]!)));

  const logout = (await other.handle(new Request(`${ORIGIN}/auth/logout`, { method: "POST", headers: { cookie } })))!;
  assert.match(logout.headers.get("set-cookie")!, /^dey_session=; .*Max-Age=0/);
  assert.equal(await auth.isAuthenticated(open(cookie)), false);
});

test("パスワードを変えると、それまでのログインは無効になる", async () => {
  const { shared } = memory();
  const cookie = cookieOf((await passwordAuth({ password: PASSWORD, sessionSeconds: 60, shared }).handle(form({ password: PASSWORD })))!);
  assert.equal(await passwordAuth({ password: `${PASSWORD}2`, sessionSeconds: 60, shared }).isAuthenticated(open(cookie)), false);
});

test("Cookie がない、形が違う、知らない値なら開けない", async () => {
  const auth = passwordAuth({ password: PASSWORD, sessionSeconds: 60, ...memory() });
  for (const cookie of [undefined, "", "dey_session=", "dey_session=1", `dey_session=${"a".repeat(43)}`, `x_dey_session=${"a".repeat(43)}`]) {
    assert.equal(await auth.isAuthenticated(open(cookie)), false, cookie);
  }
});

test("間違いが 10 回続くと、正しいパスワードも受け付けない。同時に送っても超えられない", async () => {
  const { values, shared } = memory();
  const auth = passwordAuth({ password: PASSWORD, sessionSeconds: 60, shared });
  const statuses = await Promise.all(Array.from({ length: 12 }, async () => (await auth.handle(form({ password: "違う" })))!.status));
  assert.deepEqual(statuses, [...Array(10).fill(401), 429, 429]);
  assert.equal((await auth.handle(form({ password: PASSWORD })))!.status, 429);
  values.clear(); // 期限が来た
  assert.equal((await auth.handle(form({ password: "違う" })))!.status, 401);
  assert.equal((await auth.handle(form({ password: PASSWORD })))!.status, 303);
  assert.equal(values.has("login-attempts"), false);
});

test("大きさの分からない、または大きすぎるフォームは読まない", async () => {
  const auth = passwordAuth({ password: PASSWORD, sessionSeconds: 60, ...memory() });
  assert.equal((await auth.handle(form({ password: "a".repeat(5000) })))!.status, 413);
  const unknown = form({ password: PASSWORD });
  unknown.headers.delete("content-length");
  assert.equal((await auth.handle(unknown))!.status, 413);
});

test("HTTPS で開いた画面には、HTTPS でだけ送る Cookie を渡す", async () => {
  const auth = passwordAuth({ password: PASSWORD, sessionSeconds: 60, ...memory() });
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
  const context = (password: string) => ({ env: () => password, shared: memory().shared }) as unknown as PluginContext;
  factory.create({}, context(PASSWORD));
  assert.throws(() => factory.create({}, context("short")), ConfigError);
  assert.throws(() => factory.create({ sessionDays: 0 }, context(PASSWORD)), ConfigError);
  assert.throws(() => factory.create({ days: 1 }, context(PASSWORD)), ConfigError);
});
