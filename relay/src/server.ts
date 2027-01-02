import { createServer, type Server } from "node:http";
import type { RelayConfig } from "./config.ts";
import { gitHandler, type GitOptions } from "./git.ts";
import { connectHandler, type ProxyOptions } from "./proxy.ts";
import { identifier } from "./who.ts";

export type RelayOptions = Omit<GitOptions, "identify"> & Omit<ProxyOptions, "identify"> & {
  config: RelayConfig;
  /** 合言葉のもと。あれば、合言葉で会話を見分け、その会話の名前が付いたブランチへの push だけを通す。 */
  passSecret?: string | undefined;
};

/** 作業環境から外へ出る、ただ 1 つの口。git の中継と、HTTPS の行き先の絞り込みを、同じ番号で受ける。 */
export function createRelay({ config, passSecret, upstream, token, ...proxy }: RelayOptions): Server {
  const log = proxy.log ?? (() => {});
  const identify = identifier(config, passSecret);
  const handleGit = gitHandler({ upstream, token, identify });
  const handleConnect = connectHandler({ ...proxy, identify });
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
