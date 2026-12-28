import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { getLogger } from "@logtape/logtape";

const log = getLogger(["du-et-yourself", "core", "http"]);

/** 標準の Request と Response でやり取りする関数を、Node.js の HTTP の受け口につなぐ。 */
export function createNodeServer(handle: (request: Request) => Promise<Response>): Server {
  return createServer(async (incoming, outgoing) => {
    const abort = new AbortController();
    outgoing.on("close", () => abort.abort());
    try {
      const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
      const request = new Request(`http://${incoming.headers.host ?? "unknown"}${incoming.url ?? "/"}`, {
        method: incoming.method ?? "GET",
        headers: Object.entries(incoming.headersDistinct).flatMap(([name, values]) => (values ?? []).map((v): [string, string] => [name, v])),
        signal: abort.signal,
        ...(hasBody && { body: Readable.toWeb(incoming) as BodyInit, duplex: "half" }),
      });
      const response = await handle(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body as ReadableStream), outgoing);
      else outgoing.end();
    } catch (error) {
      if (!abort.signal.aborted) log.error("返事を送れませんでした", { error });
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(400).end();
    }
  });
}
