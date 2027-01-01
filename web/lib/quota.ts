import type { QuotaWindow } from "@du-et-yourself/core/views";

const CLOCK = new Intl.DateTimeFormat("ja-JP", { hour: "numeric", minute: "2-digit" });
const DAY_AND_CLOCK = new Intl.DateTimeFormat("ja-JP", { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });

export function nameOfWindow({ label }: QuotaWindow): string {
  return `${label}の枠`;
}

/** 使った割合を、画面に出す残りに直す。戻る時刻を過ぎた値は古いので、数字を出さない。 */
export function leftOf({ usedPercent, resetsAt }: QuotaWindow, now: number): { percent: number | null; text: string; reset: string } {
  if (resetsAt !== null && resetsAt <= now) return { percent: null, text: "戻りました", reset: "いまの残りは次に答えたときに出ます" };
  const reset = resetsAt === null ? "" : `${(resetsAt - now < 12 * 60 * 60 * 1000 ? CLOCK : DAY_AND_CLOCK).format(resetsAt)} に戻る`;
  if (usedPercent === null) return { percent: null, text: "分かりません", reset };
  const percent = 100 - usedPercent;
  return { percent, text: `${percent}%`, reset };
}
