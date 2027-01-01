import assert from "node:assert/strict";
import { test } from "node:test";
import { leftOf } from "../lib/quota.ts";

const now = Date.UTC(2027, 0, 1, 3);

test("使った割合から残りを出す", () => {
  const left = leftOf({ label: "週", usedPercent: 62, resetsAt: now + 1000 }, now);
  assert.equal(left.percent, 38);
  assert.equal(left.text, "38%");
});

test("戻る時刻を過ぎた値と、取れない値は、数字にしない", () => {
  assert.deepEqual([leftOf({ label: "週", usedPercent: 62, resetsAt: now }, now)].map(({ percent, text }) => [percent, text]), [[null, "戻りました"]]);
  assert.equal(leftOf({ label: "週", usedPercent: null, resetsAt: null }, now).text, "分かりません");
});
