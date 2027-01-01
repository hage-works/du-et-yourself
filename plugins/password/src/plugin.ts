import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { getLogger } from "@logtape/logtape";
import type { AuthPlugin, SharedState } from "@du-et-yourself/core/ports";
import type { User } from "@du-et-yourself/core/records";
import { loginPage } from "./page.ts";

const log = getLogger(["du-et-yourself", "plugin", "password"]);

const COOKIE = "dey_session";
const SESSION = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-z0-9_]+)\\.([\\w-]{43})(?:;|$)`);
/** この時間に、パスワードを試せる回数。利用者ごとに、全端末の合計で数える。ログインに成功すると 0 に戻る。 */
const MAX_ATTEMPTS = 10;
const ATTEMPT_WINDOW_SECONDS = 600;
/** ログインする前の人から受け取る、フォームの大きさの上限。 */
const MAX_FORM_BYTES = 4096;

export type Account = { user: User; password: string };

export type PasswordOptions = { accounts: Account[]; sessionSeconds: number; shared: SharedState };

/**
 * ユーザー名とパスワードで、だれかを見分ける。
 *
 * ログインすると乱数を Cookie で渡し、その HMAC を Redis に期限付きで置く。
 * どの Pod でも同じように確かめられ、Redis の中身から Cookie は作れない。
 * HMAC の鍵はその人のパスワードなので、パスワードを変えるか利用者を外すと、その人のそれまでのログインは無効になる。
 */
export function passwordAuth({ accounts, sessionSeconds, shared }: PasswordOptions): AuthPlugin {
  const byId = new Map(accounts.map((account) => [account.user.id, account]));
  /** 知らないユーザー名でも、同じ手間をかけて断る。 */
  const nobody = randomUUID();

  const keyOf = ({ user, password }: Account, token: string) =>
    `login:${user.id}:${createHmac("sha256", password).update(token).digest("base64url")}`;

  /** Cookie の値は「利用者の id.乱数」。 */
  function sessionOf(request: Request): { account: Account; key: string } | null {
    const [, id, token] = request.headers.get("cookie")?.match(SESSION) ?? [];
    const account = id === undefined ? undefined : byId.get(id);
    return account && token !== undefined ? { account, key: keyOf(account, token) } : null;
  }

  async function login(request: Request): Promise<Response> {
    const length = Number(request.headers.get("content-length") ?? Number.NaN);
    if (!(length <= MAX_FORM_BYTES)) return new Response(null, { status: 413 });
    const form = new URLSearchParams(await request.text());
    const next = safePath(form.get("next"));

    // スマートフォンは、先頭を大文字にしたり、後ろに空白を足したりする。
    const name = (form.get("username") ?? "").trim().toLowerCase();
    const account = byId.get(name);
    const userId = account?.user.id;

    // 確かめる前に数える。同時に何本送っても、上限を超えて試せない。
    const attempts = `login-attempts:${userId ?? "?"}`;
    if (await shared.increment(attempts, ATTEMPT_WINDOW_SECONDS) > MAX_ATTEMPTS) {
      log.warning("間違いが続いたので、ログインを受け付けていません", { userId });
      return loginPage(429, next, name, "間違いが続いたので、受け付けを止めています。10 分ほど待ってください。");
    }
    if (!same(form.get("password") ?? "", account?.password ?? nobody) || !account) {
      log.warning("ユーザー名かパスワードが違うので、ログインを断りました", { userId });
      return loginPage(401, next, name, "ユーザー名かパスワードが違います。");
    }
    await shared.delete(attempts);
    const token = randomBytes(32).toString("base64url");
    await shared.set(keyOf(account, token), "1", sessionSeconds);
    log.info("ログインしました", { userId });
    return new Response(null, { status: 303, headers: { location: next, "set-cookie": cookie(request, `${account.user.id}.${token}`, sessionSeconds) } });
  }

  async function logout(request: Request): Promise<Response> {
    const session = sessionOf(request);
    if (session) await shared.delete(session.key);
    return new Response(null, { status: 204, headers: { "set-cookie": cookie(request, "", 0) } });
  }

  return {
    name: "password",
    async authenticate(request) {
      const session = sessionOf(request);
      return session && (await shared.get(session.key)) !== null ? session.account.user : null;
    },
    challenge(request) {
      const { pathname } = new URL(request.url);
      const location = pathname === "/" ? "/auth/login" : `/auth/login?next=${encodeURIComponent(pathname)}`;
      return new Response(null, { status: 303, headers: { location } });
    },
    async handle(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/auth/login" && request.method === "GET") return loginPage(200, safePath(searchParams.get("next")), "");
      if (pathname === "/auth/login" && request.method === "POST") return login(request);
      if (pathname === "/auth/logout" && request.method === "POST") return logout(request);
      return null;
    },
  };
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
