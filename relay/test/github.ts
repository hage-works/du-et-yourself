import { spawn } from "node:child_process";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** テストの後始末を登録する先。node:test の TestContext をそのまま渡せる。 */
export type Cleanup = { after(run: () => unknown): void };

/** 中継と、中継を使うほかのパッケージのテストで使う、GitHub の代わり。 */

export const TOKEN = "secret";

/** git に付いてくる本物のサーバーを、GitHub の代わりにする。鍵のない要求は断る。/repos/ で始まる API には api が答える。 */
export async function fakeGithub(t: Cleanup, root: string, api?: RequestListener): Promise<string> {
  const server = createServer((request, response) => {
    if (api && request.url!.startsWith("/repos/")) return void api(request, response);
    if (request.headers.authorization !== `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`) return response.writeHead(401).end();
    const url = new URL(request.url!, "http://x");
    const backend = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "bot", REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: request.headers["content-type"] ?? "",
        GIT_PROTOCOL: (request.headers["git-protocol"] as string) ?? "", HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
      },
    });
    request.pipe(backend.stdin);
    const chunks: Buffer[] = [];
    backend.stdout.on("data", (chunk) => chunks.push(chunk));
    backend.on("close", () => {
      const output = Buffer.concat(chunks);
      const end = output.indexOf("\r\n\r\n");
      const headers = Object.fromEntries(output.subarray(0, end).toString().split("\r\n").map((line) => line.split(": ") as [string, string]));
      response.writeHead(Number(headers.Status?.slice(0, 3) ?? 200), headers).end(output.subarray(end + 4));
    });
  });
  return listen(t, server);
}

export async function listen(t: Cleanup, server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
