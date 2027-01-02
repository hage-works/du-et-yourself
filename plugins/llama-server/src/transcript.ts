import type { ChatMessage } from "./chat.ts";

const DROPPED = "（古い結果なので省きました。要るなら、もう一度確かめてください）";

/** 画像 1 枚の長さ。トークンの数は画像の大きさとモデルで変わるので、大きいほうに見積もる。 */
const IMAGE_CHARS = 6_000;

const sizeOf = (message: ChatMessage) => JSON.stringify(message).length
  + (Array.isArray(message.content) ? message.content.filter(({ type }) => type === "image_url").length * IMAGE_CHARS : 0);

export const totalOf = (messages: ChatMessage[]) => messages.reduce((sum, message) => sum + sizeOf(message), 0);

/**
 * モデルが一度に読める長さに収める。超えたら、古い道具の結果から省き、足りなければ古いやり取りごと外す。
 * 少しずつ削ると llama-server が前の計算を使い回せなくなるので、結果を省くときは、一度に limit の 6 割まで減らす。
 */
export function fit(messages: ChatMessage[], limit: number): ChatMessage[] {
  let size = totalOf(messages);
  if (size <= limit) return messages;
  const target = limit * 0.6;
  const result = [...messages];
  // 直前の数件は、次に何をするかの材料なので残す。
  for (let i = 0; i < result.length - 4 && size > target; i++) {
    const message = result[i]!;
    const before = sizeOf(message);
    if (message.role === "tool" && message.content.length > DROPPED.length) result[i] = { ...message, content: DROPPED };
    else if (message.role === "assistant" && message.reasoning_content !== undefined) {
      const { reasoning_content: _dropped, ...rest } = message;
      result[i] = rest;
    }
    size += sizeOf(result[i]!) - before;
  }
  while (size > limit) {
    const next = result.findIndex((message, index) => index > 0 && message.role === "user");
    if (next === -1) break;
    size -= totalOf(result.splice(0, next));
  }
  return result;
}
