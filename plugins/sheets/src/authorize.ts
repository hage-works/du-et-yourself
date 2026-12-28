import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * 手元の Mac で 1 回だけ動かし、Google の認証情報（リフレッシュトークン）を作る。
 * 権限は drive.file（このアプリが作ったファイルだけ）に絞る。
 */
const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = process.env;
if (!clientId || !clientSecret) {
  console.error("環境変数 GOOGLE_CLIENT_ID と GOOGLE_CLIENT_SECRET を設定してください。");
  process.exit(1);
}

const state = randomBytes(16).toString("base64url");
const verifier = randomBytes(32).toString("base64url");
const server = createServer();
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

console.error("次の URL をブラウザで開いてください。\n");
console.error(
  `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/drive.file",
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  })}\n`,
);

const code = await new Promise<string>((resolve, reject) => {
  server.on("request", (request, response) => {
    const params = new URL(request.url ?? "/", redirectUri).searchParams;
    if (params.get("state") !== state) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("この画面を閉じてください。");
    const value = params.get("code");
    if (value) resolve(value);
    else reject(new Error(`許可されませんでした（${params.get("error")}）`));
  });
}).finally(() => server.close());

const response = await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  body: new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  }),
});
const token = (await response.json()) as { refresh_token?: string; error?: string };
if (!token.refresh_token) throw new Error(`リフレッシュトークンを受け取れませんでした（${token.error ?? response.status}）`);

console.error("次の値は秘密です。GOOGLE_REFRESH_TOKEN として、Sealed Secrets で暗号化してから置いてください。\n");
console.log(token.refresh_token);
