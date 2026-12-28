export type GoogleCredentials = { clientId: string; clientSecret: string; refreshToken: string };

export class GoogleApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Google の API を呼ぶ。アクセストークンは期限の前に取り直す。 */
export class GoogleClient {
  private readonly credentials: GoogleCredentials;
  private readonly fetch: typeof fetch;
  private token: { value: string; expiresAt: number } | undefined;

  constructor(credentials: GoogleCredentials, fetchImpl: typeof fetch = fetch) {
    this.credentials = credentials;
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
    const response = await this.fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      body: new URLSearchParams({
        client_id: this.credentials.clientId,
        client_secret: this.credentials.clientSecret,
        refresh_token: this.credentials.refreshToken,
        grant_type: "refresh_token",
      }),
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
}
