import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageView, ThreadView } from "@du-et-yourself/core/views";
import { arrange, needOf, withThreads } from "../lib/channels.ts";
import { timelineOf } from "../lib/steps.ts";

const message = (id: string, createdAt: number, over: Partial<MessageView> = {}): MessageView => ({ id, threadId: "t", role: "user", text: id, createdAt, ...over });
const thread = (id: string, createdAt: number, over: Partial<ThreadView> = {}): ThreadView => (
  { id, botId: "b", title: id, createdAt, updatedAt: createdAt, state: "idle", waitingUntil: null, revision: 1, role: "work", channelId: "c", ...over }
);

test("スレッドは、起こした発言と司令役の答えの間に出る", () => {
  const step = { id: "道具", threadId: "t", taskId: "a", tool: "start_thread", input: "{}", state: "done" as const, startedAt: 2 };
  const entries = withThreads(
    timelineOf([message("頼む", 1), message("任せた", 4, { role: "bot", taskId: "a" }), message("別の話", 6)], [step]),
    [thread("後", 8), thread("二つ目", 3), thread("一つ目", 2)],
  );
  assert.deepEqual(entries.map((entry) => (entry.type === "message" ? entry.message.id : entry.type === "thread" ? entry.thread.id : entry.type)),
    ["頼む", "steps", "一つ目", "二つ目", "任せた", "別の話", "後"]);
  assert.deepEqual(withThreads([], [thread("だけ", 1)]).length, 1);
});

test("利用者を待っている会話だけを、待っていると数える", () => {
  const question = { kind: "question" as const, summary: "どっち？", at: 1 };
  assert.equal(needOf(thread("a", 1, { waitingUntil: 10 }), 5), "approval");
  assert.equal(needOf(thread("a", 1, { waitingUntil: 10 }), 11), null);
  assert.equal(needOf(thread("a", 1, { lastReport: question }), 5), "answer");
  assert.equal(needOf(thread("a", 1, { lastReport: question, state: "queued" }), 5), null);
  assert.equal(needOf(thread("a", 1, { lastReport: { ...question, kind: "done" } }), 5), null);
});

test("動いているスレッドを先に並べる", () => {
  assert.deepEqual(arrange([thread("古い", 1), thread("新しい", 3), thread("動いている", 2, { state: "running" })]).map(({ id }) => id), ["動いている", "新しい", "古い"]);
});
