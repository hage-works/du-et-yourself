import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageView, StepView } from "@du-et-yourself/core/views";
import { fieldsOf, headlineOf, progressOf, timelineOf } from "../lib/steps.ts";

const message = (id: string, role: MessageView["role"], taskId?: string): MessageView => ({ id, threadId: "t", role, text: id, createdAt: 0, ...(taskId && { taskId }) });
const step = (id: string, taskId: string, over: Partial<StepView> = {}): StepView => ({ id, threadId: "t", taskId, tool: "shell", input: "{}", state: "done", startedAt: 0, ...over });
const approval = { threadId: "t", tool: "x", llm: "l", summary: "PR を作る", input: "{}", state: "waiting" as const, requestedAt: 0, expiresAt: 1 };

test("使った道具は答えの前、尋ねた許可は答えの後、途中のものは最後に並べる", () => {
  const entries = timelineOf(
    [message("頼む", "user"), message("答え", "bot", "a"), message("許可", "decision")],
    [step("1", "a"), step("2", "a", { state: "waiting", approval }), step("3", "b", { state: "running" })],
  );
  assert.deepEqual(entries.map((entry) => (entry.type === "message" ? entry.message.id : entry.type === "approval" ? `尋ねた ${entry.step.id}` : entry.steps.map((s) => s.id).join())), [
    "頼む", "1", "答え", "尋ねた 2", "許可", "3",
  ]);
});

test("道具の記録は、前の状態に戻さない", () => {
  const order = [
    step("1", "a", { state: "waiting", approval }), step("1", "a", { state: "waiting", approval: { ...approval, state: "approved" } }),
    step("1", "a", { state: "running" }), step("1", "a", { state: "done" }),
  ].map(progressOf);
  assert.deepEqual(order, order.toSorted((a, b) => a - b));
});

test("渡した値から、何をしたかを一目で見せる。途中で切れた値も見せる", () => {
  assert.equal(headlineOf(step("1", "a", { input: '{"command":"\\nls -la\\npwd"}' })), "ls -la");
  assert.equal(headlineOf(step("1", "a", { input: '{"path":"a.ts","content":"x"}' })), "a.ts");
  assert.equal(headlineOf(step("1", "a", { input: '{"path":"a.ts","cont' })), '{"path":"a.ts","cont');
  assert.equal(headlineOf(step("1", "a", { approval })), "PR を作る");
  assert.deepEqual(fieldsOf('{"title":"題","draft":false}'), [["title", "題"], ["draft", "false"]]);
});
