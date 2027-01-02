import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { BlockList, connect, isIP } from "node:net";
import type { Duplex } from "node:stream";
import type { Scope } from "./config.ts";

/** 家の中と、クラスタの中と、その機械自身を指すアドレス。 */
const PRIVATE = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3],
] as const) PRIVATE.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96]] as const) {
  PRIVATE.addSubnet(address, prefix, "ipv6");
}

/** ::ffff:10.0.0.1 のような IPv6 での書き方も、BlockList が IPv4 の決まりに照らす。::ffff:0:0/96 を足すと、IPv4 が全部当てはまってしまう。 */
export const isPrivate = (address: string): boolean => PRIVATE.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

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

/** 名前を 1 度だけ調べ、そのアドレスのどれかへつなぐ（IPv6 で出られない家では、IPv4 に替わる）。調べた後で、家の中を指すように変えられても影響しない。 */
async function publicAddresses(host: string): Promise<LookupAddress[]> {
  const addresses = (await lookup(host, { all: true })).filter(({ address }) => !isPrivate(address));
  if (addresses.length === 0) throw new Error(`${host} は、家の中かクラスタの中を指しています。`);
  return addresses;
}
