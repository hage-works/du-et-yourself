import type { Draft, TextDelta } from "@du-et-yourself/core/views";

/**
 * 途中経過に文字を足す。同じ差分を 2 回受け取っても結果は変わらない。
 * 初めから受け取れていない答えの続きなら undefined を返す（答え終えたときに全文が届く）。
 */
export function applyDelta(draft: Draft | undefined, { offset, text, ...delta }: TextDelta): Draft | undefined {
  const current = draft?.taskId === delta.taskId ? draft : undefined;
  // 引き取られる前の試みの残り。
  if (current && delta.attempt < current.attempt) return current;
  const before = current?.attempt === delta.attempt ? current.text : "";
  if (offset > before.length) return current;
  if (offset + text.length <= before.length) return current;
  return { ...delta, text: before.slice(0, offset) + text };
}
