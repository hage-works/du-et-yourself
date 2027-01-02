import type { Usage } from "@du-et-yourself/core/records";

/** /v1/chat/completions と受け渡す形。 */
export type ChatMessage =
  | { role: "user"; content: string | ContentPart[] }
  | { role: "assistant"; content: string; reasoning_content?: string; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** 画像の url には、会話を残す間は「どのファイルか」の印（images.ts）を、送るときは data: で始まる中身を入れる。 */
export type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type ChatRequest = {
  model: string;
  systemPrompt: string;
  messages: ChatMessage[];
  /** JSON Schema で書いた道具。なければ渡さない。 */
  tools: object[];
  maxTokens: number;
  signal: AbortSignal;
  onText(text: string): void;
};

export type ChatResult =
  | { ok: true; text: string; reasoning: string; calls: ToolCall[]; usage: Usage | null; finish: string }
  /** tooLong は、会話が長すぎて受け取ってもらえなかった。 */
  | { ok: false; reason: string; usage: Usage | null; tooLong?: boolean };

type Chunk = {
  choices?: {
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] | null;
    };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number } } | null;
  error?: { message?: string; type?: string };
};

/** モデルを 1 回呼び、流れてくる答えを最後まで受け取る。 */
export async function chat(url: string, apiKey: string, request: ChatRequest): Promise<ChatResult> {
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: request.model,
      messages: [{ role: "system", content: request.systemPrompt }, ...request.messages],
      // 1 つずつ結果を見てから次を決めさせる。
      ...(request.tools.length > 0 && { tools: request.tools, parallel_tool_calls: false }),
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: request.maxTokens,
    }),
    signal: request.signal,
  });
  if (!response.ok || !response.body) {
    const { error } = (await response.json().catch(() => ({}))) as Chunk;
    if (error?.type === "exceed_context_size_error") return { ok: false, reason: "会話が長すぎて、このモデルでは読めません", usage: null, tooLong: true };
    return {
      ok: false,
      reason: response.status === 401 ? "API キーが合いません" : (error?.message ?? `LLM のサーバーが ${response.status} を返しました`),
      usage: null,
    };
  }

  let text = "";
  let reasoning = "";
  let usage: Usage | null = null;
  let finish: string | null = null;
  const calls: ToolCall[] = [];
  for await (const data of events(response.body)) {
    if (data === "[DONE]") break;
    const chunk = JSON.parse(data) as Chunk;
    if (chunk.error) return { ok: false, reason: chunk.error.message ?? "LLM のサーバーが途中で失敗しました", usage };
    const [choice] = chunk.choices ?? [];
    // 考えている間の文は、答えではないので流さない。
    reasoning += choice?.delta?.reasoning_content ?? "";
    if (choice?.delta?.content) {
      text += choice.delta.content;
      request.onText(choice.delta.content);
    }
    for (const part of choice?.delta?.tool_calls ?? []) {
      const index = part.index ?? calls.length;
      const call = (calls[index] ??= { id: `call_${index}`, type: "function", function: { name: "", arguments: "" } });
      if (part.id) call.id = part.id;
      call.function.name += part.function?.name ?? "";
      call.function.arguments += part.function?.arguments ?? "";
    }
    finish = choice?.finish_reason ?? finish;
    if (chunk.usage) {
      const cached = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
      usage = {
        inputTokens: chunk.usage.prompt_tokens - cached,
        outputTokens: chunk.usage.completion_tokens,
        cacheReadTokens: cached,
        cacheWriteTokens: 0,
      };
    }
  }
  if (finish === null) return { ok: false, reason: "答えの途中で接続が切れました", usage };
  return { ok: true, text, reasoning, calls: calls.filter(Boolean), usage, finish };
}

/** Server-Sent Events の data の行を、1 つずつ返す。 */
async function* events(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop()!;
    for (const line of lines) if (line.startsWith("data:")) yield line.slice(5).trim();
  }
}
