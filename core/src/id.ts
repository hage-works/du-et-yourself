import { randomUUID } from "node:crypto";

let lastTime = 0;
let sequence = 0;

/** 時刻の順に並ぶ ID（UUIDv7）。同じミリ秒に続けて作っても、このプロセスの中では作った順に並ぶ。 */
export function newId(now = Date.now()): string {
  sequence = now === lastTime ? (sequence + 1) & 0xfff : 0;
  lastTime = now;
  const time = now.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${sequence.toString(16).padStart(3, "0")}${randomUUID().slice(18)}`;
}

export const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
