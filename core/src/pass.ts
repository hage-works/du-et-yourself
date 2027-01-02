import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * 会話ごとの合言葉。作業環境に渡し、中継が「どの会話のものか」を確かめるのに使う。
 * できるのは自分の会話の枝への push だけなので、作業環境の中のコマンドに見えてもよい。
 */
export function passOf(secret: string, threadId: string): string {
  return createHmac("sha256", secret).update(threadId).digest("hex");
}

export function checkPass(secret: string, threadId: string, pass: string): boolean {
  const expected = Buffer.from(passOf(secret, threadId));
  const given = Buffer.from(pass);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** 枝の名前に入れる、会話の短い名前。ID の終わりの 12 文字は乱数なので、ぶつからない。 */
export const shortName = (threadId: string) => threadId.slice(-12);
