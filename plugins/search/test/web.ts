import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createReader, type Reader, type ReaderOptions } from "../src/read.ts";

export type Cleanup = { after(run: () => void): void };
export type Reply = { status?: number; type?: string; headers?: Record<string, string>; body?: string | Buffer } | string;

/** Web の代わりを、この機械の中に作る。どの名前へのつなぎも、ここに来る。返すのは、そこを読む道具と、受け取った求めの一覧。 */
export async function fakeWeb(t: Cleanup, answer: (url: string) => Reply | undefined, options: ReaderOptions = {}): Promise<{ reader: Reader; seen: { url: string; headers: IncomingMessage["headers"] }[] }> {
  const seen: { url: string; headers: IncomingMessage["headers"] }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = `https://${req.headers.host}${req.url}`;
    seen.push({ url, headers: req.headers });
    const found = answer(url) ?? { status: 404 };
    const { status = 200, type = "text/html; charset=utf-8", headers = {}, body = "" } = typeof found === "string" ? { body: found } : found;
    res.writeHead(status, { "content-type": type, ...headers }).end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  const reader = createReader({
    resolve: async () => [{ address: "93.184.215.14", family: 4 }],
    open: (url, _addresses, { headers, signal }) => new Promise((done, fail) => {
      request({ host: "127.0.0.1", port, path: url.pathname + url.search, headers: { host: url.host, ...headers }, agent: false, signal }, done).on("error", fail).end();
    }),
    ...options,
  });
  return { reader, seen };
}
