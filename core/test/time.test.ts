import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError } from "../src/settings.ts";
import { checkTimeZone, localTime, today } from "../src/time.ts";

test("日付と日時は、環境変数 TZ のタイムゾーンになる", (t) => {
  const before = process.env.TZ;
  t.after(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
  const now = Date.UTC(2026, 11, 31, 17, 26, 51, 120);
  t.mock.timers.enable({ apis: ["Date"], now });
  process.env.TZ = "Asia/Tokyo";
  assert.equal(localTime(now), "2027-01-01T02:26:51.120+09:00");
  assert.equal(Date.parse(localTime(now)), now);
  assert.equal(today(), "2027-01-01");
});

test("使えないタイムゾーンは、始める前に断る", () => {
  checkTimeZone(undefined);
  checkTimeZone("Asia/Tokyo");
  assert.throws(() => checkTimeZone("Asia/Nowhere"), ConfigError);
});
