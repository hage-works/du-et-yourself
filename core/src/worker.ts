import { hostname } from "node:os";
import { getLogger, withContext } from "@logtape/logtape";
import type { RedisStore, Claim } from "./redis/store.ts";
import { LostLeaseError } from "./redis/store.ts";
import type { BotConfig, Config, ModelConfig } from "./config.ts";
import { newId } from "./id.ts";
import type { ModelPlugin, ModelResult } from "./ports.ts";
import type { Message, NewRecord, Task, Thread } from "./records.ts";
import { today } from "./time.ts";

const log = getLogger(["du-et-yourself", "core", "worker"]);

export type WorkerOptions = {
  /** 同時に進める会話の数。 */
  concurrency: number;
  /** 落ちた Pod の仕事を、別の Pod が引き取るまでの時間。 */
  leaseMs: number;
  /** 知らせを取りこぼしたときに備えて、列を見に行く間隔。 */
  pollMs: number;
  /** 引き取りを繰り返す上限。超えたら失敗として終える。 */
  maxAttempts: number;
};

export const DEFAULT_WORKER_OPTIONS: WorkerOptions = {
  concurrency: 2,
  leaseMs: 60_000,
  pollMs: 1_000,
  maxAttempts: 3,
};

/** 列からタスクを取り、Bot としてモデルを呼ぶ。どの Pod でも同じように動く。 */
export class Worker {
  readonly name = `${hostname()}:${process.pid}`;
  private readonly store: RedisStore;
  private readonly config: Config;
  private readonly plugins: Map<string, ModelPlugin>;
  private readonly options: WorkerOptions;
  private readonly running = new Map<string, AbortController>();
  private readonly active = new Set<Promise<void>>();
  private accepting = false;
  private pumping = false;
  private again = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => Promise<void>)[] = [];

  /** plugins は、設定の models の名前から引く。 */
  constructor(store: RedisStore, config: Config, plugins: Map<string, ModelPlugin>, options: Partial<WorkerOptions> = {}) {
    this.store = store;
    this.config = config;
    this.plugins = plugins;
    this.options = { ...DEFAULT_WORKER_OPTIONS, ...options };
  }

  async start(): Promise<void> {
    this.accepting = true;
    this.unsubscribe = [
      await this.store.subscribe("wake", () => void this.pump()),
      await this.store.subscribe("stop", (threadId) => this.running.get(threadId)?.abort("stop")),
    ];
    this.timer = setInterval(() => void this.pump(), this.options.pollMs);
    void this.pump();
  }

  /** 新しいタスクを取るのをやめ、途中のタスクが終わるのを待つ。 */
  async drain(): Promise<void> {
    this.accepting = false;
    clearInterval(this.timer);
    await Promise.all(this.unsubscribe.splice(0, 1).map((off) => off()));
    await Promise.all(this.active);
    await Promise.all(this.unsubscribe.splice(0).map((off) => off()));
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        while (this.accepting && this.active.size < this.options.concurrency) {
          const claim = await this.store.claim(newId(), this.options.leaseMs);
          if (!claim) break;
          // この中で出るログには、プラグインのものも含めて、どのタスクかが付く。
          const work = withContext({ threadId: claim.threadId, taskId: claim.taskId, attempt: claim.attempt }, () => this.process(claim)
            .catch((error) => {
              // 終われなかったタスクは、期限が切れた後に列から取り直される。
              if (error instanceof LostLeaseError) log.warn("別の Pod がタスクを引き取りました");
              else log.error("タスクを終われませんでした", { error });
            }))
            .finally(() => {
              this.active.delete(work);
              void this.pump();
            });
          this.active.add(work);
        }
      } while (this.again);
    } catch (error) {
      log.error("列からタスクを取れませんでした", { error });
    } finally {
      this.pumping = false;
    }
  }

  private async process(claim: Claim): Promise<void> {
    const thread = await this.store.get("threads", claim.threadId);
    if (!thread) throw new Error(`会話 ${claim.threadId} の記録がありません`);

    const task: Task = {
      threadId: claim.threadId,
      botId: thread.botId,
      messageIds: claim.messageIds,
      state: "running",
      attempt: claim.attempt,
      startedAt: Date.now(),
    };
    if (claim.stopped) return this.end(claim, thread, task, "stopped", "停止しました。");
    if (claim.attempt > this.options.maxAttempts) {
      return this.end(claim, thread, task, "failed", `${this.options.maxAttempts} 回続けて途中で終わったため、中止しました。`);
    }

    const bot = this.config.bots.find((candidate) => candidate.id === thread.botId);
    const model = bot && this.config.models[bot.llm];
    const plugin = bot && this.plugins.get(bot.llm);
    if (!bot || !model || !plugin) {
      return this.end(claim, thread, task, "failed", `Bot「${thread.botId}」が config.yaml にありません。`);
    }

    if (!(await this.store.reserveRun(today(), bot.llm, model.maxRunsPerDay))) {
      return this.end(claim, thread, task, "limited", `今日の上限（${model.maxRunsPerDay} 回）に達したので、実行しませんでした。`);
    }

    await this.store.writeAs(claim, [{ table: "tasks", id: claim.taskId, data: task }]);
    log.info("モデルを呼びます", { botId: bot.id, plugin: plugin.name, model: model.model });
    await this.callModel(claim, thread, task, bot, model, plugin);
  }

  private async callModel(
    claim: Claim, thread: Thread, task: Task, bot: BotConfig, model: ModelConfig, plugin: ModelPlugin,
  ): Promise<void> {
    const abort = new AbortController();
    this.running.set(claim.threadId, abort);
    const heartbeat = setInterval(() => {
      this.store.renew(claim, this.options.leaseMs).then(
        (state) => { if (state === "stop") abort.abort("stop"); },
        (error) => { if (error instanceof LostLeaseError) abort.abort("lost"); },
      );
    }, this.options.leaseMs / 4);
    const text = new TextBatcher((offset, chunk) => this.store.appendDraft(claim, offset, chunk));
    const startedAt = Date.now();
    let result: ModelResult;
    try {
      // 取ってから受け付け開始までの間に押された「停止」を拾う。
      if ((await this.store.renew(claim, this.options.leaseMs)) === "stop") abort.abort("stop");
      abort.signal.throwIfAborted();

      const messages = await this.store.listMessages(claim.threadId);
      // 前の試みが途中で落ちていたら、そのセッションは使わず、保存済みの会話から作り直す。
      const resume = claim.attempt === 1 && thread.resume?.plugin === plugin.name ? thread.resume : undefined;
      result = await plugin.run({
        threadId: claim.threadId,
        model: model.model,
        systemPrompt: bot.systemPrompt,
        prompt: buildPrompt(messages, claim.messageIds, resume === undefined),
        tools: bot.tools,
        ...(resume && { resume }),
        signal: abort.signal,
        onText: (chunk) => text.push(chunk),
      });
    } catch (error) {
      if (error instanceof LostLeaseError) throw error;
      result = { kind: "failed", reason: error instanceof Error ? error.message : String(error), usage: null, costUsd: null };
    } finally {
      clearInterval(heartbeat);
      this.running.delete(claim.threadId);
      await text.flush();
    }

    if (abort.signal.reason === "lost") throw new LostLeaseError("別の Pod がこの会話を引き取りました");

    const call: NewRecord = {
      table: "llm_calls",
      id: newId(),
      data: {
        threadId: claim.threadId,
        taskId: claim.taskId,
        purpose: "conversation",
        plugin: plugin.name,
        model: model.model,
        usage: "usage" in result ? result.usage : null,
        estimatedCostUsd: "costUsd" in result ? result.costUsd : null,
        durationMs: Date.now() - startedAt,
        at: startedAt,
      },
    };
    if (result.kind === "answer") {
      const { resume: _previous, ...rest } = thread;
      const next = result.session ? { ...rest, resume: { plugin: plugin.name, ...result.session } } : rest;
      return this.end(claim, next, task, "done", result.text, [call]);
    }
    if (abort.signal.aborted) return this.end(claim, thread, task, "stopped", "停止しました。", [call]);
    if (result.kind === "limited") {
      const until = result.resetsAt
        ? `${new Intl.DateTimeFormat("ja-JP", { dateStyle: "short", timeStyle: "short" }).format(result.resetsAt)} に戻ります。`
        : "";
      return this.end(claim, thread, task, "limited", `モデルの利用枠を使い切りました。${until}`, [call]);
    }
    log.error("モデルの呼び出しに失敗しました", { reason: result.reason });
    return this.end(claim, thread, task, "failed", `モデルの呼び出しに失敗しました: ${result.reason}`, [call]);
  }

  /** 結果のメッセージ、タスクの状態、会話の状態を一度に書き、次の指示へ進める。 */
  private async end(
    claim: Claim, thread: Thread, task: Task, state: Exclude<Task["state"], "running">, text: string, extra: NewRecord[] = [],
  ): Promise<void> {
    const now = Date.now();
    const answered = state === "done";
    const { resume, ...rest } = thread;
    await this.store.finish(claim, [
      ...extra,
      {
        table: "messages",
        id: newId(now),
        data: { threadId: claim.threadId, role: answered ? "bot" : "notice", text, createdAt: now, taskId: claim.taskId },
      },
      {
        table: "tasks",
        id: claim.taskId,
        data: { ...task, state, finishedAt: now, ...(!answered && { reason: text }) },
      },
      // 答えまで進まなかったセッションは続きに使わない。
      { table: "threads", id: claim.threadId, data: { ...rest, updatedAt: now, ...(answered && resume && { resume }) } },
    ]);
    log.info("タスクを終えました", { state, durationMs: now - task.startedAt });
  }
}

const HISTORY_CHARS = 60_000;

/** モデルに渡す文章。続きから始められないときは、保存済みの会話を前に付ける。 */
export function buildPrompt(messages: { id: string; data: Message }[], messageIds: string[], withHistory: boolean): string {
  // messageIds は届いた順。messages は時刻の順で、同じ時刻のものは順番が決まらない。
  // 2 人以上が書いた会話では、だれの指示かをモデルにも伝える。
  const shared = new Set(messages.flatMap(({ data }) => (data.role === "user" ? [data.author?.id] : []))).size > 1;
  const nameOf = (data: Message) => (shared && data.author ? data.author.name : null);
  const current = messageIds.flatMap((id) => {
    const data = messages.find((m) => m.id === id)?.data;
    if (!data) return [];
    const name = nameOf(data);
    return name === null ? data.text : `${name} からの指示:\n${data.text}`;
  }).join("\n\n");
  if (!withHistory) return current;

  const history: { from: string; name?: string; text: string }[] = [];
  let size = 0;
  for (const { id, data } of messages.toReversed()) {
    if (messageIds.includes(id) || data.role === "notice") continue;
    size += data.text.length;
    if (size > HISTORY_CHARS) break;
    const name = nameOf(data);
    history.unshift({ from: data.role === "user" ? "user" : "you", ...(name !== null && { name }), text: data.text });
  }
  if (history.length === 0) return current;
  return `これまでの会話の記録です（JSON）。\n${JSON.stringify(history)}\n\n次の指示に答えてください。\n\n${current}`;
}

/** 細かく届く文字を、0.1 秒ごとにまとめて流す。 */
class TextBatcher {
  private buffer = "";
  private timer: ReturnType<typeof setTimeout> | undefined;
  private last: Promise<void> = Promise.resolve();
  private sent = 0;
  private readonly send: (offset: number, text: string) => Promise<void>;

  /** offset は、それまでに渡した文字数。 */
  constructor(send: (offset: number, text: string) => Promise<void>) {
    this.send = send;
  }

  push(text: string): void {
    this.buffer += text;
    this.timer ??= setTimeout(() => void this.flush(), 100);
  }

  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const text = this.buffer;
    this.buffer = "";
    if (text) {
      const offset = this.sent;
      this.sent += text.length;
      // 途中経過は画面のためだけのもの。流せなくてもタスクは続ける。
      this.last = this.last.then(() => this.send(offset, text)).catch((error) => log.warn("途中経過を流せませんでした", { error }));
    }
    return this.last;
  }
}
