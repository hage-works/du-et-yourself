"use client";

import type { ThreadView } from "@du-et-yourself/core/views";
import { NEED_LABELS, needOf, REPORT_LABELS } from "../lib/channels.ts";

export const STATE_LABELS: Record<Exclude<ThreadView["state"], "idle">, string> = {
  queued: "順番待ち",
  running: "答えています",
  stopping: "停止しています",
};

/** 会話が動いているか、利用者を待っているか、どう終わったか。 */
export function ThreadState({ thread }: { thread: ThreadView }) {
  const need = needOf(thread, Date.now());
  if (need) return <strong className="asking">{NEED_LABELS[need]}</strong>;
  if (thread.state !== "idle") return <strong className="busy">{thread.role === "work" && thread.state === "running" ? "進行中" : STATE_LABELS[thread.state]}</strong>;
  return thread.lastReport ? <span className="meta">{REPORT_LABELS[thread.lastReport.kind]}</span> : null;
}
