import assert from "node:assert/strict";
import { test } from "node:test";
import type { When } from "../src/records.ts";
import { describeWhen, nextAfter, parseWhen, type WhenInput } from "../src/when.ts";

process.env.TZ = "Asia/Tokyo";
/** 2027-01-02（土）20:00 */
const NOW = Date.parse("2027-01-02T20:00:00+09:00");
const local = (ms: number | null) => (ms === null ? null : Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO("Asia/Tokyo").toPlainDateTime().toString({ smallestUnit: "minute" }));

test("頼んだ時刻を、次に始める時刻と日本語にする", () => {
  const cases: [WhenInput, string, string][] = [
    [{ repeat: "once", date: "2027-01-05", time: "09:00" }, "2027-01-05T09:00", "1/5（火）9:00 に 1 回"],
    [{ repeat: "once", afterMinutes: 30 }, "2027-01-02T20:30", "1/2（土）20:30 に 1 回"],
    [{ repeat: "daily", time: "20:00" }, "2027-01-03T20:00", "毎日 20:00"],
    [{ repeat: "daily", time: "20:01" }, "2027-01-02T20:01", "毎日 20:01"],
    [{ repeat: "weekdays", time: "09:00" }, "2027-01-04T09:00", "平日 9:00"],
    [{ repeat: "weekly", days: ["thu", "mon"], time: "18:30" }, "2027-01-04T18:30", "毎週 月・木 18:30"],
    [{ repeat: "weekly", days: ["sat"], time: "08:00" }, "2027-01-09T08:00", "毎週 土 8:00"],
    [{ repeat: "monthly", dayOfMonth: 25, time: "09:00" }, "2027-01-25T09:00", "毎月 25 日 9:00"],
    [{ repeat: "monthly", dayOfMonth: 1, time: "09:00" }, "2027-02-01T09:00", "毎月 1 日 9:00"],
    [{ repeat: "interval", everyMinutes: 90 }, "2027-01-02T21:30", "90 分ごと"],
    [{ repeat: "interval", everyMinutes: 120 }, "2027-01-02T22:00", "2 時間ごと"],
  ];
  for (const [input, next, text] of cases) {
    const when = parseWhen(input, NOW);
    assert.ok(typeof when !== "string", String(when));
    assert.equal(local(nextAfter(when, NOW)), next);
    assert.equal(describeWhen(when), text);
  }
});

test("足りない項目と過ぎた時刻は、直し方を返す", () => {
  const cases: [WhenInput, RegExp][] = [
    [{ repeat: "daily" }, /time に/], [{ repeat: "daily", time: "25:00" }, /time に/], [{ repeat: "once", time: "09:00" }, /date に/],
    [{ repeat: "once", date: "2027-02-30", time: "09:00" }, /date に/], [{ repeat: "once", date: "2027-01-02", time: "19:00" }, /もう過ぎています/],
    [{ repeat: "weekly", time: "09:00" }, /days に/], [{ repeat: "monthly", time: "09:00" }, /dayOfMonth に/], [{ repeat: "interval", everyMinutes: 5 }, /everyMinutes に/],
  ];
  for (const [input, expected] of cases) assert.match(String(parseWhen(input, NOW)), expected);
});

test("その日のない月は終わりの日に、止まっていた間隔は元の刻みに戻る", () => {
  const monthly: When = { repeat: "monthly", day: 31, time: "09:00" };
  assert.equal(local(nextAfter(monthly, Date.parse("2027-01-31T10:00:00+09:00"))), "2027-02-28T09:00");
  assert.equal(describeWhen(monthly), "毎月 終わりの日 9:00");
  const interval: When = { repeat: "interval", minutes: 60, from: NOW };
  assert.equal(local(nextAfter(interval, NOW + 5.5 * 3_600_000)), "2027-01-03T02:00");
  assert.equal(local(nextAfter(interval, NOW + 3_600_000)), "2027-01-02T22:00");
});
