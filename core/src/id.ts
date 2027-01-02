import { createHash, randomUUID } from "node:crypto";

let lastTime = 0;
let sequence = 0;

/** 時刻の順に並ぶ ID（UUIDv7）。同じミリ秒に続けて作っても、このプロセスの中では作った順に並ぶ。 */
export function newId(now = Date.now()): string {
  sequence = now === lastTime ? (sequence + 1) & 0xfff : 0;
  lastTime = now;
  const time = now.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${sequence.toString(16).padStart(3, "0")}${randomUUID().slice(18)}`;
}

/** 同じ名前からは、いつも同じ ID（UUIDv8）。2 つの Pod が同じことを始めても、記録が 1 つになる。 */
export function idFrom(name: string): string {
  const hash = createHash("sha256").update(name).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
