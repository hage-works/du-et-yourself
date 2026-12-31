import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { ConfigError } from "@du-et-yourself/core/settings";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
/** サービスアカウントが触れるのは、共有されたファイルだけ。その中でもスプレッドシートに限る。 */
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";

/** Google のサービスアカウント（プログラム用のアカウント）の鍵。 */
export type ServiceAccount = { email: string; keyId: string; privateKey: KeyObject };

/** Google Cloud からダウンロードした JSON の鍵を読む。失敗しても、中身はエラーに載せない。 */
export function parseServiceAccount(json: string): ServiceAccount {
  try {
    const { type, client_email: email, private_key_id: keyId, private_key: pem } = JSON.parse(json);
    if (type === "service_account" && email && keyId && pem) return { email, keyId, privateKey: createPrivateKey(pem) };
  } catch {
    // 下でまとめて断る。
  }
  throw new ConfigError("GOOGLE_SERVICE_ACCOUNT_KEY に、サービスアカウントの鍵（JSON の全体）を入れてください");
}

export class GoogleApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Google の API を呼ぶ。アクセストークンは期限の前に取り直す。 */
export class GoogleClient {
  private readonly account: ServiceAccount;
  private readonly fetch: typeof fetch;
  private token: { value: string; expiresAt: number } | undefined;

  constructor(account: ServiceAccount, fetchImpl: typeof fetch = fetch) {
    this.account = account;
    this.fetch = fetchImpl;
  }

  async call<T>(method: "GET" | "POST", url: string, body?: unknown): Promise<T> {
    const response = await this.fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${await this.accessToken()}`,
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    if (response.status === 401) this.token = undefined;
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 500);
      throw new GoogleApiError(response.status, `Google の API が ${response.status} を返しました: ${detail}`);
    }
    return (await response.json()) as T;
  }

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value;
    const response = await this.fetch(TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: this.assertion() }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const { error } = (await response.json().catch(() => ({}))) as { error?: string };
      throw new GoogleApiError(response.status, `Google の認証に失敗しました（${error ?? response.status}）`);
    }
    const token = (await response.json()) as { access_token: string; expires_in: number };
    this.token = { value: token.access_token, expiresAt: Date.now() + (token.expires_in - 60) * 1000 };
    return token.access_token;
  }

  /** 秘密鍵で署名した、1 時間だけ有効な依頼書（JWT）。 */
  private assertion(): string {
    const { email, keyId, privateKey } = this.account;
    const now = Math.floor(Date.now() / 1000);
    const content = [
      { alg: "RS256", typ: "JWT", kid: keyId },
      { iss: email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 },
    ].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
    return `${content}.${sign("sha256", Buffer.from(content), privateKey).toString("base64url")}`;
  }
}
