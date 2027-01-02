import type { RedisStore } from "./redis/store.ts";

/** 進めている作業を止め、まだ始めていない指示を取り消す。止めるものがなければ false。 */
export async function stopThread(store: RedisStore, threadId: string): Promise<boolean> {
  const { stopped, dropped } = await store.stop(threadId);
  // 始める前に取り消した指示が許可への返事なら、許可されたことも行わない。
  const undone = await store.viewSteps((await store.viewMessages(dropped)).flatMap((message) => message.stepId ?? []));
  await store.write(undone.filter(({ state }) => state === "waiting").map(({ id, approval: _approval, ...step }) => ({
    table: "task_steps", id, data: { ...step, state: "stopped", finishedAt: Date.now() },
  })));
  return stopped;
}
