import type { StepState } from "@du-et-yourself/core/records";
import type { MessageView, StepView } from "@du-et-yourself/core/views";

/** 大きいほうが新しい。同じ道具の記録は、この順にしか進まない。 */
export function progressOf({ state, approval }: StepView): number {
  if (state === "waiting") return approval?.state === "approved" ? 1 : 0;
  return state === "running" ? 2 : 3;
}

const LABELS: Record<StepState, string> = {
  running: "実行中",
  waiting: "許可待ち",
  done: "完了",
  failed: "失敗",
  rejected: "断りました",
  withdrawn: "取り下げ",
  stopped: "停止",
  unknown: "行われたか分かりません",
};

export const labelOfState = (state: StepState) => LABELS[state];

/** 渡した値のうち、何をしたかが一目で分かるもの。長い値は途中で切れているので、JSON として読めないことがある。 */
export function headlineOf({ input, approval }: StepView): string {
  if (approval) return approval.summary;
  let value: unknown;
  try { value = JSON.parse(input); } catch { return input.slice(0, 200); }
  const { command, path, name } = value as Record<string, unknown>;
  const text = command ?? path ?? name ?? input;
  return String(text).trim().split("\n")[0]!.slice(0, 200);
}

/** 覚えたか忘れたなら、それを知らせる文。次の会話からの答えが変わるので、畳まずに見せる。channel は、チャンネルだけのこと。 */
export function memoryChangeOf({ tool, state, input, output }: StepView): { text: string; channel: boolean } | null {
  if (state !== "done") return null;
  if (tool === "forget") return output === undefined ? null : { text: output, channel: false };
  if (tool !== "remember") return null;
  try {
    const { text, scope } = JSON.parse(input) as { text: string; scope?: string };
    const channel = scope === "channel";
    // ほかの Bot には渡らないことを、その場で伝える。渡すかどうかは、覚えていることの画面で決める。
    const area = /区画「(.+?)」/.exec(output ?? "")?.[1];
    const only = area === undefined ? "" : `（区画「${area}」の Bot だけ）`;
    return { text: `${channel ? "このチャンネルのこととして" : ""}覚えました: ${text}${only}`, channel };
  } catch { return { text: "覚えました", channel: false }; }
}

/** 渡した値を、名前と中身に分ける。 */
export function fieldsOf(input: string): [string, string][] {
  let value: unknown;
  try { value = JSON.parse(input); } catch { return [["", input]]; }
  return Object.entries(value as Record<string, unknown>).map(([name, item]) => [name, typeof item === "string" ? item : JSON.stringify(item)]);
}

export type Entry =
  | { type: "message"; message: MessageView }
  /** 1 つの答えの中で使った道具。 */
  | { type: "steps"; key: string; steps: StepView[] }
  | { type: "approval"; step: StepView };

/** 会話に出す順に並べる。使った道具は答えの前に、尋ねた許可は答えの後に置く。 */
export function timelineOf(messages: MessageView[], steps: StepView[]): Entry[] {
  const byTask = Map.groupBy(steps, (step) => step.taskId);
  const entriesOf = (taskId: string): { before: Entry[]; after: Entry[] } => {
    const all = byTask.get(taskId) ?? [];
    byTask.delete(taskId);
    const plain = all.filter((step) => !step.approval);
    return {
      before: plain.length > 0 ? [{ type: "steps", key: taskId, steps: plain }] : [],
      after: all.filter((step) => step.approval).map((step) => ({ type: "approval", step })),
    };
  };
  const entries = messages.flatMap((message): Entry[] => {
    const { before, after } = message.taskId === undefined ? { before: [], after: [] } : entriesOf(message.taskId);
    return [...before, { type: "message", message }, ...after];
  });
  // まだ答え終えていないもの。
  for (const taskId of [...byTask.keys()]) {
    const { before, after } = entriesOf(taskId);
    entries.push(...before, ...after);
  }
  return entries;
}
