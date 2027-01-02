import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type Options, type SDKMessage, type SDKUserMessage, type SessionStore } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { getLogger } from "@logtape/logtape";
import type { ModelFile, ModelPlugin, ModelRequest, ModelResult, SharedState } from "@du-et-yourself/core/ports";
import type { Usage } from "@du-et-yourself/core/records";
import type { Quota } from "@du-et-yourself/core/views";
import { functionOptions } from "./functions.ts";
import { contentOf, Input } from "./input.ts";
import { MODELS, refuse, refusedModels } from "./models.ts";
import { quotaFrom, toMillis } from "./quota.ts";
import { FileMarks } from "./file-marks.ts";
import { WEB_INSTRUCTIONS, webOptions } from "./web.ts";

const log = getLogger(["du-et-yourself", "plugin", "claude-pro"]);

export type ClaudeOptions = {
  /** claude setup-token で作ったトークン。 */
  oauthToken: string;
  sessions: SessionStore;
  /** 前に見せたファイル。続きから始めるときに要る。 */
  file(id: string): Promise<ModelFile | null>;
  /** 最後に届いた枠の残りを置く。どの Pod が答えても、同じ残りを見せる。 */
  shared: Pick<SharedState, "get" | "set">;
  /** テストで差し替える。 */
  start?: (params: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options }) => AsyncIterable<SDKMessage>;
};

/** Claude Pro の利用枠で、Claude Agent SDK から Claude を呼ぶ。 */
export function claudePro({ oauthToken, sessions, file, shared, start = query }: ClaudeOptions): ModelPlugin {
  return {
    name: "claude-pro",
    tools: ["web"],
    models: MODELS,
    reads: async () => ["image", "pdf"],
    refused: () => refusedModels(shared),
    async run(request) {
      const home = await mkdtemp(join(tmpdir(), "dey-claude-"));
      // セッションは作業フォルダーの名前で引かれるので、どの Pod でも同じ場所にする。
      const cwd = join(tmpdir(), "dey-workspace");
      await mkdir(cwd, { recursive: true });
      const abort = new AbortController();
      const onAbort = () => abort.abort();
      const { files = [] } = request;
      const marks = new FileMarks(sessions, file);
      marks.know(files);
      const input = new Input(contentOf(request.prompt, files));
      request.signal.addEventListener("abort", onAbort, { once: true });
      try {
        request.signal.throwIfAborted();
        const messages = start({
          // ファイルは、発言を 1 つずつ渡す形でだけ見せられる。
          prompt: request.functions.length + files.length > 0 ? input : request.prompt,
          options: optionsFor(request, oauthToken, marks, home, cwd, abort, input),
        });
        const result = await collect(messages, request, (quota) => saveQuota(shared, quota), () => input.close());
        if (result.kind === "refused") {
          await refuse(shared, request.model);
          return { kind: "unavailable", reason: `いまの契約では、${request.model} を使えません。別のモデルを選んでください。` };
        }
        return result;
      } finally {
        input.close();
        request.signal.removeEventListener("abort", onAbort);
        await rm(home, { recursive: true, force: true });
      }
    },
    async quota() {
      const saved = await shared.get(QUOTA_KEY);
      return saved === null ? null : (JSON.parse(saved) as Quota);
    },
  };
}

const QUOTA_KEY = "claude-pro:quota";
/** 週の枠が戻るまでより長く置く。 */
const QUOTA_TTL_SECONDS = 8 * 24 * 60 * 60;

/** 残りは画面のためだけのもの。置けなくても、答えは続ける。 */
async function saveQuota(shared: ClaudeOptions["shared"], quota: Quota): Promise<void> {
  await shared.set(QUOTA_KEY, JSON.stringify(quota), QUOTA_TTL_SECONDS)
    .catch((error) => log.warn("枠の残りを置けませんでした", { error }));
}

function optionsFor(
  request: ModelRequest, oauthToken: string, marks: FileMarks, home: string, cwd: string, abort: AbortController, input: Input,
): Options {
  const web = request.tools.includes("web") ? webOptions() : null;
  const functions = request.functions.length > 0 ? functionOptions(request, input, (files) => marks.know(files)) : null;
  return {
    model: request.model,
    ...(request.effort && { effort: request.effort }),
    systemPrompt: web ? `${request.systemPrompt}\n\n${WEB_INSTRUCTIONS}` : request.systemPrompt,
    // 設定ファイルと、そこに書かれた MCP は無効にする。ツールは、config.yaml で Bot に持たせたものだけを渡す。
    tools: [],
    ...web,
    ...functions,
    allowedTools: [...(web?.allowedTools ?? []), ...(functions?.allowedTools ?? [])],
    settingSources: [],
    strictMcpConfig: true,
    includePartialMessages: true,
    sessionStore: marks,
    abortController: abort,
    cwd,
    ...(request.resume ? { resume: request.resume.sessionId } : { sessionId: randomUUID() }),
    // 渡すのは必要なものだけ。API キーを渡すと、契約の利用枠ではなく従量課金になる。
    env: {
      PATH: process.env.PATH,
      // Claude Code は、この時刻で今日の日付をモデルに伝える。
      TZ: process.env.TZ,
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      CLAUDE_CODE_OAUTH_TOKEN: oauthToken,
      // 使えないモデルを選んだときに、黙って別のモデルが答えないようにする。
      CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1",
      CLAUDE_AGENT_SDK_CLIENT_APP: "du-et-yourself/0.0.0",
    },
  };
}

async function collect(
  messages: AsyncIterable<SDKMessage>, request: ModelRequest, onQuota: (quota: Quota) => Promise<void>,
  onResult: () => void,
): Promise<ModelResult | { kind: "refused" }> {
  let limited: { resetsAt?: number } | undefined;
  let refused = false;
  let mirrorFailed = false;
  let wrote = false;
  const cut: (Usage | null)[] = [];
  let result: Extract<SDKMessage, { type: "result" }> | undefined;
  try {
    for await (const message of messages) {
      if (message.type === "stream_event" && message.parent_tool_use_id === null) {
        const { event } = message;
        if (event.type === "content_block_start") {
          // 道具を使う前と後の文章が、画面でつながって見えないようにする。
          if (wrote && event.content_block.type === "text") request.onText("\n\n");
          if (event.content_block.type === "tool_use") log.info("道具を使います", { tool: event.content_block.name });
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          wrote = true;
          request.onText(event.delta.text);
        }
      } else if (message.type === "assistant" && message.error === "model_not_found") {
        refused = true;
      } else if (message.type === "rate_limit_event") {
        const { status, resetsAt } = message.rate_limit_info;
        if (status === "rejected") limited = resetsAt === undefined ? {} : { resetsAt: toMillis(resetsAt) };
        const quota = quotaFrom(message.rate_limit_info, Date.now());
        if (quota) await onQuota(quota);
      } else if (message.type === "system" && message.subtype === "mirror_error") {
        mirrorFailed = true;
        log.warn("セッションの写しが欠けました。次は保存済みの会話から作り直します");
      } else if (message.type === "result" && (message.terminal_reason === "aborted_tools" || message.terminal_reason === "aborted_streaming") && !request.signal.aborted) {
        // PDF を見せるために切り上げた番の終わり（functions.ts）。次の番が続く。
        cut.push(usageOf(message.usage));
      } else if (message.type === "result") {
        result = message;
        onResult();
      }
    }
  } catch (error) {
    // 1 回きりの query() は、失敗の result を返した後に例外も投げる。
    if (!result) {
      if (refused) return { kind: "refused" };
      if (limited) return { kind: "limited", ...limited };
      throw error;
    }
  }
  if (!result) throw new Error("Claude Code が結果を返さずに終わりました");

  const usage = [...cut, usageOf(result.usage)].reduce(addUsage, null);
  const costUsd = costSince(result.total_cost_usd, request.resume?.costUsd);
  if (result.subtype === "success" && !result.is_error) {
    return {
      kind: "answer",
      text: result.result,
      // 写しが欠けたセッションは再開に使えない。次は保存済みの会話から作り直す。
      ...(!mirrorFailed && { session: { sessionId: result.session_id, costUsd: result.total_cost_usd } }),
      usage,
      costUsd,
    };
  }
  if (refused) return { kind: "refused" };
  if (limited) return { kind: "limited", ...limited };
  const reason = result.subtype === "success" ? result.result : result.errors.join("\n") || result.subtype;
  return { kind: "failed", reason, usage, costUsd };
}

/** 再開したセッションの金額は前回までの累計を含むので、差を取る。 */
function costSince(total: number, before = 0): number {
  return total >= before ? total - before : total;
}

function addUsage(a: Usage | null, b: Usage | null): Usage | null {
  if (!a || !b) return a ?? b;
  return {
    inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens, cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

function usageOf(usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }): Usage | null {
  const result = {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens,
    cacheWriteTokens: usage.cache_creation_input_tokens,
  };
  // すべて 0 は、使用量が返らなかった呼び出し。
  return Object.values(result).every((n) => n === 0) ? null : result;
}
