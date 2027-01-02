import type { IncomingMessage } from "node:http";
import { scopeOf, shortName } from "@du-et-yourself/core/pass";
import type { RelayConfig, Scope } from "./config.ts";

/** 求めをした会話。見分けられなければ null。branchPrefix は、push してよいブランチの名前の初め。 */
export type Who = { branchPrefix: string } | null;

/** 作業環境の git が付ける見出し。「会話の ID 合言葉」の形。GitHub には渡さない。 */
const PASS_HEADER = "x-duet-thread";

/**
 * 合言葉から、求めをした会話と、できることの範囲を決める。合言葉は、git は見出しで、ほかは中継の URL の利用者名（会話の ID）とパスワードで渡す。
 * 範囲を分けていれば、合言葉のない求めには何も許さない。分けていなければ、読むことと外へつなぐことは、だれにでも許す。
 * secret がなければ会話を見分けず、だれにでも branchPrefix への push を許す。
 */
export function identifier({ branchPrefix, scopes }: RelayConfig, secret: string | undefined) {
  if (secret === undefined && !("" in scopes)) throw new Error("relay の scopes を使うには、環境変数 THREAD_PASS_SECRET を設定してください");
  return function identify(request: IncomingMessage): { who: Who; scope: Scope | null } {
    if (secret === undefined) return { who: { branchPrefix }, scope: scopes[""]! };
    const [threadId, pass] = credentials(request);
    const name = threadId && pass ? scopeOf(secret, threadId, pass) : null;
    return { who: name === null ? null : { branchPrefix: `${branchPrefix}${shortName(threadId!)}/` }, scope: scopes[name ?? ""] ?? null };
  };
}

function credentials({ headers }: IncomingMessage): string[] {
  const own = headers[PASS_HEADER];
  if (typeof own === "string") return own.split(" ");
  const [kind, value] = headers["proxy-authorization"]?.split(" ") ?? [];
  return kind?.toLowerCase() === "basic" && value ? Buffer.from(value, "base64").toString("utf8").split(":") : [];
}
