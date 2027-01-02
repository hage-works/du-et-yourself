import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryView, StepView } from "@du-et-yourself/core/views";
import { groupsOf, linesOf } from "../lib/memories.ts";
import { memoryChangeOf } from "../lib/steps.ts";

test("いつも守る決まりを先頭に古い順で、あとは場面ごとに並べる", () => {
  const memory = (id: string, createdAt: number, topic?: string): MemoryView => ({ id, scope: "person", owner: "", kind: "rule", text: id, createdAt, updatedAt: createdAt, ...(topic && { topic }) });
  const groups = groupsOf([memory("d", 4, "図"), memory("c", 3), memory("b", 2, "図"), memory("a", 1)]);
  assert.deepEqual(groups.map(({ title, memories }) => [title, memories.map(({ id }) => id).join("")]), [["いつも守る決まり", "ac"], ["図", "db"]]);
});

test("1 行に 1 つの文に分け、箇条書きの記号を外す", () => {
  assert.deepEqual(linesOf("- 一つ目\n\n  ・二つ目\n3. 三つ目\n-5 度まで"), ["一つ目", "二つ目", "三つ目", "-5 度まで"]);
});

test("覚えたことと忘れたことだけを、答えの所に出す", () => {
  const step = (over: Partial<StepView>): StepView => ({ id: "s", threadId: "t", taskId: "k", tool: "remember", input: '{"text":"短く書く"}', state: "done", startedAt: 1, ...over });
  assert.equal(memoryChangeOf(step({}))?.text, "覚えました: 短く書く");
  assert.deepEqual(memoryChangeOf(step({ input: '{"text":"短く書く","scope":"channel"}' })), { text: "このチャンネルのこととして覚えました: 短く書く", channel: true });
  assert.equal(memoryChangeOf(step({ output: "覚えました（abcdef）。読めるのは、区画「家」の Bot だけです。" }))?.text, "覚えました: 短く書く（区画「家」の Bot だけ）");
  assert.equal(memoryChangeOf(step({ tool: "forget", output: "忘れました: 短く書く" }))?.text, "忘れました: 短く書く");
  assert.equal(memoryChangeOf(step({ state: "failed" })), null);
  assert.equal(memoryChangeOf(step({ tool: "recall" })), null);
});
