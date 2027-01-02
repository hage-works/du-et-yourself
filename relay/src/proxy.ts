import type { LookupAddress } from "node:dns";
import type { IncomingMessage } from "node:http";
import { connect, isIP } from "node:net";
import type { Duplex } from "node:stream";
import { publicAddresses } from "@du-et-yourself/core/net";
import type { Scope } from "./config.ts";

export type ProxyOptions = {
  /** この求めをした会話の、できることの範囲。 */
  identify: (request: IncomingMessage) => { scope: Scope | null };
  /** テストで差し替える。 */
  resolve?: (host: string) => Promise<LookupAddress[]>;
  port?: number;
  log?: (message: string) => void;
};

/** HTTPS の行き先を、名前で絞る。中身は読まず、そのまま通す。 */
export function connectHandler({ identify, resolve = publicAddresses, port = 443, log = () => {} }: ProxyOptions) {
  return async function handle(request: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    client.on("error", () => client.destroy());
    const refuse = (status: string, reason: string) => {
      log(`${request.url} へつなぐのを断りました: ${reason}`);
      client.end(`HTTP/1.1 ${status}\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\n\r\n${reason}\n`);
    };
    const match = /^([\w.-]+):(\d+)$/.exec(request.url ?? "");
    const host = match?.[1]!.toLowerCase().replace(/\.$/, "");
    if (!host || isIP(host) || Number(match![2]) !== port) return refuse("403 Forbidden", `名前で書いた ${port} 番だけにつなげます。`);
    const { scope } = identify(request);
    if (!scope) return refuse("407 Proxy Authentication Required", "どの会話からか分からないので、断りました。");
    if (!allows(scope.hosts, host)) return refuse("403 Forbidden", `${host} は、この作業環境からつなげる先に入っていません。`);
    let addresses: LookupAddress[];
    try {
      addresses = await resolve(host);
    } catch (error) {
      return refuse("502 Bad Gateway", error instanceof Error ? error.message : String(error));
    }
    const server = connect({ host, port, autoSelectFamily: true, lookup: (_name, _options, done) => done(null, addresses) });
    server.on("connect", () => {
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (head.length > 0) server.write(head);
      server.pipe(client).pipe(server);
    });
    server.on("error", (error: NodeJS.ErrnoException & { errors?: Error[] }) => {
      if (!server.connecting && client.writable) return refuse("502 Bad Gateway", `${host} につながりません（${(error.errors ?? [error]).map(({ message }) => message).join("、")}）。`);
      client.destroy();
    });
    client.on("close", () => server.destroy());
  };
}

const allows = (hosts: string[], name: string): boolean =>
  hosts.some((host) => host === "*" || host === name || (host.startsWith("*.") && name.endsWith(host.slice(1))));
