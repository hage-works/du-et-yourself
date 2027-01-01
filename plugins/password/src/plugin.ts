import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getLogger } from "@logtape/logtape";
import type { AuthPlugin, SharedState } from "@du-et-yourself/core/ports";
import { loginPage } from "./page.ts";

const log = getLogger(["du-et-yourself", "plugin", "password"]);

const COOKIE = "dey_session";
/** この時間に、パスワードを試せる回数。全端末の合計。ログインに成功すると 0 に戻る。 */
const MAX_ATTEMPTS = 10;
const ATTEMPT_WINDOW_SECONDS = 600;
/** ログインする前の人から受け取る、フォームの大きさの上限。 */
const MAX_FORM_BYTES = 4096;

export type PasswordOptions = { password: string; sessionSeconds: number; shared: SharedState };

/**
 * 1 つのパスワードを知っている人だけに開く。
 *
 * ログインすると乱数を Cookie で渡し、その HMAC を Redis に期限付きで置く。
 * どの Pod でも同じように確かめられ、Redis の中身から Cookie は作れない。
 * HMAC の鍵はパスワードなので、パスワードを変えると、それまでのログインはすべて無効になる。
 */
export function passwordAuth({ password, sessionSeconds, shared }: PasswordOptions): AuthPlugin {
  const keyOf = (token: string) => `login:${createHmac("sha256", password).update(token).digest("base64url")}`;

  async function login(request: Request): Promise<Response> {
    const length = Number(request.headers.get("content-length") ?? Number.NaN);
    if (!(length <= MAX_FORM_BYTES)) return new Response(null, { status: 413 });
    const form = new URLSearchParams(await request.text());
    const next = safePath(form.get("next"));

    // 確かめる前に数える。同時に何本送っても、上限を超えて試せない。
    if (await shared.increment("login-attempts", ATTEMPT_WINDOW_SECONDS) > MAX_ATTEMPTS) {
      log.warning("パスワードの間違いが続いたので、ログインを受け付けていません");
      return loginPage(429, next, "間違いが続いたので、受け付けを止めています。10 分ほど待ってください。");
    }
    if (!same(form.get("password") ?? "", password)) {
      log.warning("パスワードが違うので、ログインを断りました");
      return loginPage(401, next, "パスワードが違います。");
    }
    await shared.delete("login-attempts");
    const token = randomBytes(32).toString("base64url");
    await shared.set(keyOf(token), "1", sessionSeconds);
    log.info("ログインしました");
    return new Response(null, { status: 303, headers: { location: next, "set-cookie": cookie(request, token, sessionSeconds) } });
  }

  async function logout(request: Request): Promise<Response> {
    const token = tokenOf(request);
    if (token) await shared.delete(keyOf(token));
    return new Response(null, { status: 204, headers: { "set-cookie": cookie(request, "", 0) } });
  }

  return {
    name: "password",
    async isAuthenticated(request) {
      const token = tokenOf(request);
      return token !== null && (await shared.get(keyOf(token))) !== null;
    },
    challenge(request) {
      const { pathname } = new URL(request.url);
      const location = pathname === "/" ? "/auth/login" : `/auth/login?next=${encodeURIComponent(pathname)}`;
      return new Response(null, { status: 303, headers: { location } });
    },
    async handle(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/auth/login" && request.method === "GET") return loginPage(200, safePath(searchParams.get("next")));
      if (pathname === "/auth/login" && request.method === "POST") return login(request);
      if (pathname === "/auth/logout" && request.method === "POST") return logout(request);
      return null;
    },
  };
}

function tokenOf(request: Request): string | null {
  return request.headers.get("cookie")?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{43})(?:;|$)`))?.[1] ?? null;
}

function cookie(request: Request, value: string, maxAge: number): string {
  // HTTPS で開いた画面には、HTTPS でだけ送り返す Cookie を渡す。入口のプロキシの後ろでも、Origin にはブラウザが開いた URL が入る。
  const secure = request.headers.get("origin")?.startsWith("https://") ? "; Secure" : "";
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/** かかる時間から、どこまで合っているかを知られないように比べる。 */
function same(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** ログインの後に開く場所。ほかのサイトへは移さない。 */
export function safePath(path: string | null): string {
  return path !== null && /^\/(?!\/)[\w/.-]*$/.test(path) ? path : "/";
}
