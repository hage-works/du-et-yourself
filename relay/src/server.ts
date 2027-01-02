import { createServer, type Server } from "node:http";
import { gitHandler, type GitOptions } from "./git.ts";
import { connectHandler, type ProxyOptions } from "./proxy.ts";

/** 作業環境から外へ出る、ただ 1 つの口。git の中継と、HTTPS の行き先の絞り込みを、同じ番号で受ける。 */
export function createRelay(git: GitOptions, proxy: ProxyOptions): Server {
  const log = proxy.log ?? (() => {});
  const handleGit = gitHandler(git);
  const handleConnect = connectHandler(proxy);
  // 大きなリポジトリの取得と push は、数分かかることがある。
  const server = createServer({ requestTimeout: 0 }, (request, response) => {
    if (request.url === "/healthz") return void response.end("ok");
    log(`${request.method} ${request.url}`);
    handleGit(request, response).catch((error) => {
      log(`中継に失敗しました: ${error instanceof Error ? `${error.message} ${error.cause ?? ""}` : error}`);
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { "content-type": "text/plain; charset=utf-8" }).end("中継に失敗しました。\n");
    });
  });
  server.on("connect", (request, socket, head) => void handleConnect(request, socket, head));
  return server;
}
