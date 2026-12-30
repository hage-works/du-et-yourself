import assert from "node:assert/strict";
import { test } from "node:test";
import { applyDelta } from "../lib/draft.ts";

const delta = (offset: number, text: string, attempt = 1, taskId = "a") => ({ threadId: "t", taskId, attempt, offset, text });
const draft = (text: string, attempt = 1, taskId = "a") => ({ threadId: "t", taskId, attempt, text });

test("届いた順につなげ、2 回届いた分は足さない", () => {
  let current = applyDelta(undefined, delta(0, "こん"));
  current = applyDelta(current, delta(2, "にちは"));
  assert.deepEqual(current, draft("こんにちは"));
  assert.deepEqual(applyDelta(current, delta(0, "こん")), current);
  assert.deepEqual(applyDelta(current, delta(2, "にちは")), current);
});

test("途中からしか受け取れない答えは出さない", () => {
  assert.equal(applyDelta(undefined, delta(5, "続き")), undefined);
  assert.equal(applyDelta(draft("前の答え", 1, "b"), delta(5, "続き")), undefined);
});

test("別の Pod がやり直したら、初めから書き直す", () => {
  assert.deepEqual(applyDelta(draft("前の試み"), delta(0, "次", 2)), draft("次", 2));
  assert.deepEqual(applyDelta(draft("次", 2), delta(4, "の残り", 1)), draft("次", 2));
});
