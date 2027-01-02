import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * 会話ごとの合言葉。作業環境に渡し、中継が「どの会話の、どの範囲のものか」を確かめるのに使う。
 * できるのは、その範囲を読むことと、自分の会話の枝への push だけなので、作業環境の中のコマンドに見えてもよい。
 */
export function passOf(secret: string, threadId: string, scope = ""): string {
  const sign = createHmac("sha256", secret).update(scope === "" ? threadId : `${threadId} ${scope}`).digest("hex");
  return scope === "" ? sign : `${scope}.${sign}`;
}

/** 合言葉が本物なら、中継の設定の範囲の名前（分けていなければ空の文字）。違えば null。 */
export function scopeOf(secret: string, threadId: string, pass: string): string | null {
  const scope = pass.slice(0, Math.max(0, pass.lastIndexOf(".")));
  const expected = Buffer.from(passOf(secret, threadId, scope));
  const given = Buffer.from(pass);
  return expected.length === given.length && timingSafeEqual(expected, given) ? scope : null;
}

/** 枝の名前に入れる、会話の短い名前。ID の終わりの 12 文字は乱数なので、ぶつからない。 */
export const shortName = (threadId: string) => threadId.slice(-12);
