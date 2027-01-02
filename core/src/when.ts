import type { Day, When } from "./records.ts";

/**
 * 予定の時刻。決まった形の項目で持ち、どのタイムゾーンで読むかは、ほかの時刻と同じく環境変数 TZ で決まる。
 * cron の式のような 1 行の記号にしないのは、モデルが書いた内容を、利用者が画面で読んで確かめられるようにするため。
 */

export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const satisfies Day[];

const DAY_NAMES: Record<Day, string> = { mon: "月", tue: "火", wed: "水", thu: "木", fri: "金", sat: "土", sun: "日" };
const WEEKDAYS: Day[] = ["mon", "tue", "wed", "thu", "fri"];
/** これより短い間隔では、前の回が終わる前に次が来やすく、モデルの枠も使い切りやすい。 */
export const MIN_INTERVAL = 10;

const zone = () => Temporal.Now.timeZoneId();
const zoned = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone());
const at = (date: Temporal.PlainDate, time: string) => date.toZonedDateTime({ timeZone: zone(), plainTime: Temporal.PlainTime.from(time) }).epochMilliseconds;

/** after より後で、最初に来る時刻。もう来ないなら null。 */
export function nextAfter(when: When, after: number): number | null {
  if (when.repeat === "once") {
    const ms = Temporal.PlainDateTime.from(when.at).toZonedDateTime(zone()).epochMilliseconds;
    return ms > after ? ms : null;
  }
  if (when.repeat === "interval") {
    const step = when.minutes * 60_000;
    return when.from + (Math.floor((after - when.from) / step) + 1) * step;
  }
  const today = zoned(after).toPlainDate();
  const dates = when.repeat === "weekly"
    ? Array.from({ length: 8 }, (_, days) => today.add({ days })).filter((date) => when.days.includes(DAYS[date.dayOfWeek - 1]!))
    : [0, 1].map((months) => today.with({ day: 1 }).add({ months }).with({ day: when.day }, { overflow: "constrain" }));
  return dates.map((date) => at(date, when.time)).find((ms) => ms > after) ?? null;
}

/** モデルが書く項目。どれが要るかは repeat で決まる。 */
export type WhenInput = {
  repeat: "once" | "daily" | "weekdays" | "weekly" | "monthly" | "interval";
  date?: string | undefined; time?: string | undefined; afterMinutes?: number | undefined; days?: Day[] | undefined; dayOfMonth?: number | undefined; everyMinutes?: number | undefined;
};

/** 読めなければ、直し方を書いた文を返す。 */
export function parseWhen(input: WhenInput, now: number): When | string {
  const { repeat, date, time, afterMinutes, days, dayOfMonth, everyMinutes } = input;
  if (repeat === "interval") {
    if (everyMinutes === undefined || everyMinutes < MIN_INTERVAL) return `everyMinutes に、${MIN_INTERVAL} 以上の分を書いてください。`;
    return { repeat, minutes: everyMinutes, from: now };
  }
  if (repeat === "once" && afterMinutes !== undefined) return { repeat, at: zoned(now + afterMinutes * 60_000).toPlainDateTime().toString({ smallestUnit: "minute", roundingMode: "ceil" }) };
  const clock = time === undefined ? null : plain(() => Temporal.PlainTime.from(time).toString({ smallestUnit: "minute" }));
  if (clock === null) return "time に、始める時刻を 24 時間の「09:00」の形で書いてください。";
  if (repeat === "once") {
    const day = date === undefined ? null : plain(() => Temporal.PlainDate.from(date).toString());
    if (day === null) return "date に、始める日を「2027-01-05」の形で書いてください。";
    const when: When = { repeat, at: `${day}T${clock}` };
    return nextAfter(when, now) === null ? `${describeWhen(when)} は、もう過ぎています。いまは ${describeTime(now)} です。` : when;
  }
  if (repeat === "monthly") return dayOfMonth === undefined ? "dayOfMonth に、始める日（1〜31）を書いてください。" : { repeat, day: dayOfMonth, time: clock };
  const chosen = repeat === "daily" ? [...DAYS] : repeat === "weekdays" ? WEEKDAYS : DAYS.filter((day) => days?.includes(day));
  return chosen.length === 0 ? "days に、始める曜日を書いてください。" : { repeat: "weekly", days: chosen, time: clock };
}

function plain(read: () => string): string | null {
  try { return read(); } catch { return null; }
}

/** 例: 平日 9:00、毎週 月・木 9:00、毎月 25 日 9:00、1/5（火）9:00 に 1 回。 */
export function describeWhen(when: When): string {
  if (when.repeat === "once") return `${describeTime(Temporal.PlainDateTime.from(when.at).toZonedDateTime(zone()).epochMilliseconds)} に 1 回`;
  if (when.repeat === "interval") return when.minutes % 60 === 0 ? `${when.minutes / 60} 時間ごと` : `${when.minutes} 分ごと`;
  const time = when.time.replace(/^0/, "");
  if (when.repeat === "monthly") return `毎月 ${when.day === 31 ? "終わりの日" : `${when.day} 日`} ${time}`;
  const same = (days: readonly Day[]) => days.length === when.days.length && days.every((day) => when.days.includes(day));
  return `${same(DAYS) ? "毎日" : same(WEEKDAYS) ? "平日" : `毎週 ${when.days.map((day) => DAY_NAMES[day]).join("・")}`} ${time}`;
}

/** 例: 1/5（火）9:00 */
export function describeTime(ms: number): string {
  const { month, day, dayOfWeek, hour, minute } = zoned(ms);
  return `${month}/${day}（${DAY_NAMES[DAYS[dayOfWeek - 1]!]}）${hour}:${String(minute).padStart(2, "0")}`;
}

/** 例: 2027-01-02（土） */
export function describeDate(ms: number): string {
  const date = zoned(ms);
  return `${date.toPlainDate().toString()}（${DAY_NAMES[DAYS[date.dayOfWeek - 1]!]}）`;
}
