import type { ReportKind } from "@du-et-yourself/core/records";
import type { StepView, ThreadView } from "@du-et-yourself/core/views";
import type { Entry } from "./steps.ts";

export const REPORT_LABELS: Record<ReportKind, string> = { done: "終わりました", question: "聞きたいことがあります", blocked: "進めません" };

export type StreamEntry = Entry | { type: "thread"; thread: ThreadView };

/** スレッドを、起こしたときの位置に差し込む。 */
export function withThreads(entries: Entry[], threads: ThreadView[]): StreamEntry[] {
  const rest = threads.toSorted((a, b) => a.createdAt - b.createdAt);
  const merged = entries.flatMap((entry): StreamEntry[] => {
    if (entry.type !== "message") return [entry];
    const next = rest.findIndex((thread) => thread.createdAt > entry.message.createdAt);
    const before = rest.splice(0, next === -1 ? rest.length : next);
    return [...before.map((thread) => ({ type: "thread" as const, thread })), entry];
  });
  return [...merged, ...rest.map((thread) => ({ type: "thread" as const, thread }))];
}

/** 動いているものを先に、残りを新しい順に並べる。 */
export function arrange(threads: ThreadView[]): ThreadView[] {
  return threads.toSorted((a, b) => Number(b.state !== "idle") - Number(a.state !== "idle") || b.updatedAt - a.updatedAt);
}

export type Need = "approval" | "answer";

/** この会話が、利用者の何を待っているか。続きが動き始めたら、もう待っていない。 */
export function needOf({ waitingUntil, state, lastReport }: ThreadView, now: number): Need | null {
  if (waitingUntil !== null && waitingUntil > now) return "approval";
  return state === "idle" && lastReport?.kind === "question" ? "answer" : null;
}

export const NEED_LABELS: Record<Need, string> = { approval: "許可待ち", answer: "返事待ち" };

/** いま返事ができる、許可の待ち。 */
export const isAsking = ({ state, approval }: StepView, now: number) => state === "waiting" && approval?.state === "waiting" && approval.expiresAt > now;
