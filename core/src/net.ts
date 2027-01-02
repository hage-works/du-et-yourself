import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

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

/** 名前を 1 度だけ調べ、そのアドレスのどれかへつなぐ（IPv6 で出られない家では、IPv4 に替わる）。調べた後で、家の中を指すように変えられても影響しない。 */
export async function publicAddresses(host: string, resolve = (name: string): Promise<LookupAddress[]> => lookup(name, { all: true })): Promise<LookupAddress[]> {
  const addresses = (await resolve(host)).filter(({ address }) => !isPrivate(address));
  if (addresses.length === 0) throw new Error(`${host} は、家の中かクラスタの中を指しています。`);
  return addresses;
}
