import { randomUUID } from "node:crypto";
import { getLogger } from "@logtape/logtape";
import { toJSONSchema } from "zod";
import type { Availability, ModelFile, ModelPlugin, ModelRequest, ModelResult, PluginContext, SessionLog, ToolOutput, ToolSpec } from "@du-et-yourself/core/ports";
import type { FileKind, Usage } from "@du-et-yourself/core/records";
import { chat, type ChatMessage, type ToolCall } from "./chat.ts";
import { contentOf, withImages } from "./images.ts";
import { fit, totalOf } from "./transcript.ts";

const log = getLogger(["du-et-yourself", "plugin", "llama-server"]);

export type LlamaServerOptions = {
  /** llama-server の場所。最後の / は付けない。 */
  url: string;
  apiKey: string;
  /** 道具とのやり取りも含めた会話を、次の指示のために置く。 */
  sessions: SessionLog;
  /** 画像を見られるかを覚えておく。機械が眠っている間は、確かめられない。 */
  shared: Pick<PluginContext["shared"], "get" | "set">;
  /** 前に見せた画像。会話には中身を残さない。 */
  file: PluginContext["file"];
  /** モデルが一度に読める長さ。llama-server の起動時の値に合わせる。 */
  contextTokens?: number;
  /** つながらないときに見せる文。眠っている機械の起こし方など。 */
  unreachable?: string;
  /** どの Bot が使うときも足す指示。このモデルの癖を抑えるためのもの。 */
  instructions?: string;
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

const CONTEXT_TOKENS = 65_536;

/** 最後に使ってから会話を残す期間。消えた後は、保存済みのメッセージから作り直す。 */
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

/** 読めない値で続けて道具を呼んだら、諦める回数。 */
const MAX_BROKEN_CALLS = 3;

const UNREACHABLE = "LLM のサーバーにつながりません。機械が眠っているか、電源が切れているか、通信が許可されていません。";
const REFUSED = "機械は起きていますが、LLM のサーバーが動いていません。起きた直後なら、少し待ってください。";

/** llama.cpp の llama-server を呼ぶ。眠る機械の上で動いていることがあるので、つながらないことを失敗と区別して返す。 */
export function llamaServer({ url, apiKey, sessions, shared, file, contextTokens = CONTEXT_TOKENS, unreachable = UNREACHABLE, instructions, timing }: LlamaServerOptions): ModelPlugin {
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

  /** 起動のときに、画像を読むためのファイル（mmproj）を渡されたか。/props も、降ろしてあるモデルを載せ直さない。 */
  async function reads(): Promise<readonly FileKind[]> {
    const key = `llama-server:vision:${url}`;
    const vision = await fetch(`${url}/props`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(connectMs) })
      .then(async (response) => (response.ok ? ((await response.json()) as { modalities?: { vision?: boolean } }).modalities?.vision === true : null))
      .catch(() => null);
    if (vision === null) return (await shared.get(key)) === "yes" ? ["image"] : [];
    await shared.set(key, vision ? "yes" : "no", SESSION_TTL_SECONDS);
    return vision ? ["image"] : [];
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
    reads,
    async check(): Promise<Availability> {
      const state = await health();
      return typeof state === "string" ? { ready: true } : { ready: false, reason: state.reason };
    },
    async run(asked) {
      const request = instructions === undefined ? asked : { ...asked, systemPrompt: `${asked.systemPrompt}\n\n${instructions}` };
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
        const sessionId = request.resume?.sessionId ?? randomUUID();
        const key = `llama-server:${sessionId}`;
        const saved = request.resume ? await sessions.loadSession(key) : [];
        if (request.resume && saved.length === 0) return { kind: "forgotten" };
        const added: ChatMessage[] = [{ role: "user", content: contentOf(request.prompt, request.files) }];
        const vision = (await reads()).includes("image");
        // 道具が見せるものには、ID から読み直せないものもある。
        const seen = new Map<string, ModelFile>();
        const callTool: ModelRequest["callTool"] = async (name, input) => {
          const output = await request.callTool(name, input);
          for (const shown of output.files ?? []) seen.set(shown.id, shown);
          return output;
        };
        const result = await converse(
          { url, apiKey, request: { ...request, callTool }, expand: (messages) => withImages(messages, vision ? async (id) => seen.get(id) ?? file(id) : async () => null), signal: AbortSignal.any([request.signal, gone.signal]), contextTokens },
          saved.map((json) => JSON.parse(json) as ChatMessage), added,
        );
        if (result.kind !== "answer") return result;
        await sessions.appendSession(key, added.map((message) => ({ json: JSON.stringify(message) })), SESSION_TTL_SECONDS);
        return { ...result, session: { sessionId, costUsd: 0 } };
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

type Conversation = {
  url: string;
  apiKey: string;
  request: ModelRequest;
  /** 画像の印を、中身に置き換える。 */
  expand(messages: ChatMessage[]): Promise<ChatMessage[]>;
  signal: AbortSignal;
  contextTokens: number;
};

/** モデルが道具を呼ばずに答えるまで、呼ばれた道具の結果を渡して続ける。増えたやり取りは added に足す。 */
async function converse(
  { url, apiKey, request, expand, signal, contextTokens }: Conversation, before: ChatMessage[], added: ChatMessage[],
): Promise<ModelResult> {
  const tools = request.functions.map(describe);
  let usage: Usage | null = null;
  // 1 トークンの文字数は文章によって違うので、初めは少なめに見積もり、返ってきた使用量で直す。
  let charsPerToken = 1.5;
  let broken = 0;
  let nudged = false;
  let wrote = false;
  const failed = (reason: string): ModelResult => ({ kind: "failed", reason, usage, costUsd: null });

  for (;;) {
    const room = (contextTokens - MAX_TOKENS) * charsPerToken - request.systemPrompt.length - JSON.stringify(tools).length;
    const send = async (messages: ChatMessage[]) => {
      let started = false;
      return chat(url, apiKey, {
        model: request.model, systemPrompt: request.systemPrompt, messages: await expand(messages), tools, maxTokens: MAX_TOKENS, signal,
        onText(text) {
          // 道具を使う前と後の文章が、画面でつながって見えないようにする。
          if (wrote && !started) request.onText("\n\n");
          started = wrote = true;
          request.onText(text);
        },
      });
    };
    let messages = fit([...before, ...added], room);
    let result = await send(messages);
    if (!result.ok && result.tooLong) {
      // 見積もりが外れていたので、実際に断られた長さから減らす。
      messages = fit(messages, totalOf(messages) * 0.8);
      result = await send(messages);
    }
    usage = add(usage, result.usage);
    if (!result.ok) return failed(result.reason);
    if (result.usage) {
      const sent = totalOf(messages) + request.systemPrompt.length + JSON.stringify(tools).length;
      charsPerToken = Math.max(0.5, sent / (result.usage.inputTokens + result.usage.cacheReadTokens) * 0.9);
    }

    let { text } = result;
    const { calls, reasoning, finish } = result;
    if (calls.length > 0) {
      const outputs = await Promise.all(calls.map((call) => callTool(request, call)));
      broken = outputs.some((output) => output === null) ? broken + 1 : 0;
      added.push({
        role: "assistant", content: text, ...(reasoning && { reasoning_content: reasoning }),
        // 読めない値を会話に残すと、サーバーが次の呼び出しごと断る。
        tool_calls: calls.map((call, i) => (outputs[i] === null ? { ...call, function: { ...call.function, arguments: "{}" } } : call)),
      });
      for (const [i, call] of calls.entries()) {
        added.push({ role: "tool", tool_call_id: call.id, content: outputs[i]?.text ?? "渡された値が JSON として読めないので、動かしていません。値を短くするか、分けて、もう一度呼んでください。" });
      }
      if (broken >= MAX_BROKEN_CALLS) return failed("道具に渡す値を、続けて正しく書けませんでした");
      const said = await request.incoming?.();
      const shown = outputs.flatMap((output) => output?.files ?? []);
      if (shown.length > 0) added.push({ role: "user", content: contentOf("", shown) });
      if (said) added.push({ role: "user", content: contentOf(said.text, said.files) });
      continue;
    }

    if (finish === "length") {
      log.warn("長さの上限で答えが切れました", { usage });
      if (text.trim() === "") return failed("考えている途中で長さの上限に達しました");
      text += "\n\n（長さの上限に達したので、ここで切れています）";
    }
    if (text.trim() === "") {
      // 道具を使った後に、何も書かずに終えることがある。一度だけ、答えを書くように頼む。
      if (nudged || added.length === 1) return failed("空の答えが返りました");
      nudged = true;
      added.push({ role: "user", content: "ここまでの結果をもとに、利用者への答えを書いてください。" });
      continue;
    }
    added.push({ role: "assistant", content: text });
    // 家の機械で動くので、API の金額はない。
    return { kind: "answer", text: text.trimStart(), usage, costUsd: null };
  }
}

/** 渡された値を読めなければ null。 */
async function callTool(request: ModelRequest, call: ToolCall): Promise<ToolOutput | null> {
  let input: unknown;
  try { input = JSON.parse(call.function.arguments || "{}"); } catch { return null; }
  return request.callTool(call.function.name, input);
}

/**
 * 長さの上限は渡さない。llama-server は道具の値の形を文法に直して守らせるが、長い文字列の上限があると、文法が大きくなりすぎて、要求の全体を断る。
 * 上限は、道具を動かす前に中心が確かめ、超えていればモデルに伝える。
 */
function describe({ name, description, input }: ToolSpec): object {
  const { $schema: _version, ...parameters } = toJSONSchema(input, { io: "input", override: ({ jsonSchema }) => void delete jsonSchema.maxLength });
  return { type: "function", function: { name, description, parameters } };
}

function add(a: Usage | null, b: Usage | null): Usage | null {
  if (!a || !b) return a ?? b;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

/** fetch の例外は、原因を cause に入れて投げられる。 */
function codeOf(error: unknown): unknown {
  return ((error as { cause?: { code?: unknown } }).cause ?? (error as { code?: unknown })).code;
}
