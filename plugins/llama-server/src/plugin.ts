import { getLogger } from "@logtape/logtape";
import type { Availability, ModelPlugin, ModelRequest, ModelResult } from "@du-et-yourself/core/ports";
import type { Usage } from "@du-et-yourself/core/records";

const log = getLogger(["du-et-yourself", "plugin", "llama-server"]);

export type LlamaServerOptions = {
  /** llama-server の場所。最後の / は付けない。 */
  url: string;
  apiKey: string;
  /** つながらないときに見せる文。眠っている機械の起こし方など。 */
  unreachable?: string;
  /** テストで縮める。 */
  timing?: Partial<Timing>;
};

type Timing = {
  /** これだけ待ってもつながらなければ、眠っているとみなす。 */
  connectMs: number;
  /** モデルを読み込んでいる間、もう一度確かめるまでの間隔と、待つ上限。 */
  loadPollMs: number;
  loadMs: number;
  /** 答えを待つ間、機械がまだ起きているかを確かめる間隔。 */
  watchMs: number;
};

const TIMING: Timing = { connectMs: 5_000, loadPollMs: 2_000, loadMs: 300_000, watchMs: 15_000 };

/** 考える文も含めた長さ。止まらなくなったモデルが、機械を使い続けないための上限。 */
const MAX_TOKENS = 16_384;

const UNREACHABLE = "LLM のサーバーにつながりません。機械が眠っているか、電源が切れているか、通信が許可されていません。";
const REFUSED = "機械は起きていますが、LLM のサーバーが動いていません。起きた直後なら、少し待ってください。";

/** llama.cpp の llama-server を呼ぶ。眠る機械の上で動いていることがあるので、つながらないことを失敗と区別して返す。 */
export function llamaServer({ url, apiKey, unreachable = UNREACHABLE, timing }: LlamaServerOptions): ModelPlugin {
  const { connectMs, loadPollMs, loadMs, watchMs } = { ...TIMING, ...timing };

  /** /health は鍵なしで答え、降ろしてあるモデルを載せ直さない。 */
  async function health(): Promise<"ok" | "loading" | { reason: string }> {
    try {
      const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(connectMs) });
      await response.body?.cancel();
      if (response.ok) return "ok";
      if (response.status === 503) return "loading";
      return { reason: `LLM のサーバーが ${response.status} を返しました。` };
    } catch (error) {
      return { reason: codeOf(error) === "ECONNREFUSED" ? REFUSED : unreachable };
    }
  }

  async function waitUntilReady(signal: AbortSignal): Promise<string | null> {
    const deadline = Date.now() + loadMs;
    while (true) {
      const state = await health();
      signal.throwIfAborted();
      if (state === "ok") return null;
      if (state !== "loading") return state.reason;
      if (Date.now() > deadline) return "LLM のサーバーがモデルを読み込み終わりません。";
      await new Promise((resolve) => setTimeout(resolve, loadPollMs));
      signal.throwIfAborted();
    }
  }

  return {
    name: "llama-server",
    tools: [],
    async check(): Promise<Availability> {
      const state = await health();
      return typeof state === "string" ? { ready: true } : { ready: false, reason: state.reason };
    },
    async run(request) {
      const reason = await waitUntilReady(request.signal);
      if (reason !== null) return { kind: "unavailable", reason };

      // 途中で機械が眠ると、接続は切れずに黙る。続けて 2 回つながらなければ、答えを待つのをやめる。
      const gone = new AbortController();
      let misses = 0;
      let asking = false;
      const watch = setInterval(() => {
        if (asking) return;
        asking = true;
        void health().then((state) => {
          asking = false;
          misses = typeof state === "string" ? 0 : misses + 1;
          if (misses >= 2) gone.abort();
        });
      }, watchMs);
      try {
        return await complete(url, apiKey, request, AbortSignal.any([request.signal, gone.signal]));
      } catch (error) {
        request.signal.throwIfAborted();
        if (gone.signal.aborted) return { kind: "unavailable", reason: `答えの途中でつながらなくなりました。${unreachable}` };
        throw error;
      } finally {
        clearInterval(watch);
      }
    },
  };
}

type Chunk = {
  choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[];
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number } } | null;
  error?: { message?: string };
};

async function complete(url: string, apiKey: string, request: ModelRequest, signal: AbortSignal): Promise<ModelResult> {
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: request.model,
      messages: [{ role: "system", content: request.systemPrompt }, { role: "user", content: request.prompt }],
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: MAX_TOKENS,
    }),
    signal,
  });
  if (!response.ok || !response.body) {
    const { error } = (await response.json().catch(() => ({}))) as Chunk;
    const reason = response.status === 401 ? "API キーが合いません" : (error?.message ?? `LLM のサーバーが ${response.status} を返しました`);
    return { kind: "failed", reason, usage: null, costUsd: null };
  }

  let text = "";
  let usage: Usage | null = null;
  let finish: string | null = null;
  for await (const data of events(response.body)) {
    if (data === "[DONE]") break;
    const chunk = JSON.parse(data) as Chunk;
    if (chunk.error) return { kind: "failed", reason: chunk.error.message ?? "LLM のサーバーが途中で失敗しました", usage, costUsd: null };
    const [choice] = chunk.choices ?? [];
    // 考えている間の文（reasoning_content）は、答えではないので流さない。
    if (choice?.delta?.content) {
      text += choice.delta.content;
      request.onText(choice.delta.content);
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
  // 家の機械で動くので、API の金額はない。
  if (finish === null) return { kind: "failed", reason: "答えの途中で接続が切れました", usage, costUsd: null };
  if (finish === "length") {
    log.warn("長さの上限で答えが切れました", { usage });
    if (text.trim() === "") return { kind: "failed", reason: "考えている途中で長さの上限に達しました", usage, costUsd: null };
    text += "\n\n（長さの上限に達したので、ここで切れています）";
  }
  if (text.trim() === "") return { kind: "failed", reason: "空の答えが返りました", usage, costUsd: null };
  return { kind: "answer", text: text.trimStart(), usage, costUsd: null };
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

/** fetch の例外は、原因を cause に入れて投げられる。 */
function codeOf(error: unknown): unknown {
  return ((error as { cause?: { code?: unknown } }).cause ?? (error as { code?: unknown })).code;
}
