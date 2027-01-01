import { hostname } from "node:os";
import { getLogger, withContext } from "@logtape/logtape";
import type { RedisStore, Claim } from "./redis/store.ts";
import { LostLeaseError } from "./redis/store.ts";
import { CHOOSER_SYSTEM_PROMPT, chooserPrompt, parseDecision } from "./choice.ts";
import type { BotConfig, Config } from "./config.ts";
import { newId } from "./id.ts";
import { ModelCatalog } from "./models.ts";
import type { ModelPlugin, ModelRequest, ModelResult } from "./ports.ts";
import type { AnsweredBy, LlmCall, Message, NewRecord, Task, Thread } from "./records.ts";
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

/** 取ったタスクを持ち続けている間のもの。 */
type Lease = { abort: AbortController; release: () => void };

/** 列からタスクを取り、Bot としてモデルを呼ぶ。どの Pod でも同じように動く。 */
export class Worker {
  readonly name = `${hostname()}:${process.pid}`;
  private readonly store: RedisStore;
  private readonly config: Config;
  private readonly plugins: Map<string, ModelPlugin>;
  private readonly models: ModelCatalog;
  private readonly options: WorkerOptions;
  private readonly running = new Map<string, AbortController>();
  private readonly active = new Set<Promise<void>>();
  private accepting = false;
  private pumping = false;
  private again = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => Promise<void>)[] = [];

  /** plugins は、設定の models の名前から引く。 */
  constructor(
    store: RedisStore, config: Config, plugins: Map<string, ModelPlugin>, options: Partial<WorkerOptions> = {},
    models = new ModelCatalog(store, config, plugins),
  ) {
    this.store = store;
    this.config = config;
    this.plugins = plugins;
    this.models = models;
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
    if (!bot) {
      return this.end(claim, thread, task, "failed", `Bot「${thread.botId}」が config.yaml にありません。`);
    }

    // 前に始めた試みが途中で落ちていても、ここから先は期限を延ばし続ける。
    const lease = this.hold(claim);
    const calls: NewRecord[] = [];
    try {
      // 取ってから受け付け開始までの間に押された「停止」を拾う。
      if ((await this.store.renew(claim, this.options.leaseMs)) === "stop") lease.abort.abort("stop");
      const messages = await this.store.listMessages(claim.threadId);
      const answeredBy = await this.decide(claim, bot, messages, lease.abort.signal, calls);
      if (lease.abort.signal.reason === "lost") throw new LostLeaseError("別の Pod がこの会話を引き取りました");
      if (lease.abort.signal.aborted) return await this.end(claim, thread, task, "stopped", "停止しました。", calls);
      if ("undecided" in answeredBy) {
        return await this.end(claim, thread, task, "undecided", `${answeredBy.undecided}\nモデルを選んで、もう一度送ってください。`, calls);
      }
      await this.answer(claim, thread, task, bot, messages, answeredBy, lease, calls);
    } finally {
      lease.release();
    }
  }

  /** タスクの期限を延ばし続け、停止と引き取りを signal で知らせる。 */
  private hold(claim: Claim): Lease {
    const abort = new AbortController();
    this.running.set(claim.threadId, abort);
    const heartbeat = setInterval(() => {
      this.store.renew(claim, this.options.leaseMs).then(
        (state) => { if (state === "stop") abort.abort("stop"); },
        (error) => { if (error instanceof LostLeaseError) abort.abort("lost"); },
      );
    }, this.options.leaseMs / 4);
    return {
      abort,
      release: () => {
        clearInterval(heartbeat);
        if (this.running.get(claim.threadId) === abort) this.running.delete(claim.threadId);
      },
    };
  }

  /** どのモデルに答えさせるか。人が指していればそのまま従い、任されていれば AI に聞く。ここに切り替えの規則は置かない。 */
  private async decide(
    claim: Claim, bot: BotConfig, messages: { id: string; data: Message }[], signal: AbortSignal, calls: NewRecord[],
  ): Promise<AnsweredBy | { undecided: string }> {
    const choice = claim.messageIds
      .map((id) => messages.find((message) => message.id === id)?.data.choice)
      .findLast((candidate) => candidate !== undefined);
    const named = (llm: string, chosenBy: AnsweredBy["chosenBy"]): AnsweredBy | { undecided: string } => {
      const model = this.config.models[llm];
      return model ? { llm, model: model.model, chosenBy } : { undecided: `選んだモデル ${llm} が config.yaml にありません。` };
    };
    if (choice?.by !== "ai") return choice ? named(choice.llm, "person") : named(bot.llm, "default");

    const models = await this.models.list();
    const instruction = buildPrompt(messages, claim.messageIds, false);
    const recent = messages
      .filter(({ id, data }) => !claim.messageIds.includes(id) && data.role !== "notice")
      .slice(-4)
      .map(({ data }) => ({ from: data.role === "user" ? "user" : "bot", text: data.text.slice(0, 1_000) }));
    // 判断を頼む相手は、Bot のいつものモデルから順に当たる。頼めなかったことも、次の相手に材料として渡す。
    const failures = new Map<string, string>();
    const judges = models.toSorted((a, b) => Number(b.name === bot.llm) - Number(a.name === bot.llm));
    for (const { name, model, availability, limit } of judges) {
      if (signal.aborted) break;
      const plugin = this.plugins.get(name);
      if (!plugin || !availability.ready) continue;
      if (!(await this.store.reserveRun(today(), name, limit))) continue;
      log.info("どのモデルに答えさせるかを AI に聞きます", { plugin: plugin.name, model });
      const startedAt = Date.now();
      const result = await run(plugin, {
        threadId: claim.threadId,
        model,
        systemPrompt: CHOOSER_SYSTEM_PROMPT,
        prompt: chooserPrompt(instruction, recent, models, failures),
        tools: [],
        signal,
        onText: () => {},
      });
      calls.push(callRecord(claim, "choice", plugin.name, model, result, startedAt));
      if (result.kind !== "answer") {
        if (!signal.aborted) log.warn("AI に選ばせられませんでした", { model, reason: reasonOf(result) });
        failures.set(name, reasonOf(result));
        continue;
      }
      const decision = parseDecision(result.text, models.map((candidate) => candidate.name));
      if (!decision) {
        log.warn("AI の選んだ結果を読めませんでした", { model });
        continue;
      }
      if (decision.llm === null) return { undecided: `AI はモデルを決めず、あなたに聞くことにしました。${decision.reason}` };
      return { llm: decision.llm, model: this.config.models[decision.llm]!.model, chosenBy: "ai", reason: decision.reason };
    }
    return { undecided: "AI に選ばせようとしましたが、判断できるモデルがありませんでした。" };
  }

  private async answer(
    claim: Claim, thread: Thread, task: Task, bot: BotConfig, messages: { id: string; data: Message }[],
    answeredBy: AnsweredBy, lease: Lease, calls: NewRecord[],
  ): Promise<void> {
    const { llm, model } = answeredBy;
    const plugin = this.plugins.get(llm);
    if (!plugin) return this.end(claim, thread, task, "failed", `モデル ${llm} のプラグインがありません。`, calls);
    const limit = this.config.models[llm]!.maxRunsPerDay;
    if (!(await this.store.reserveRun(today(), llm, limit))) {
      return this.end(claim, thread, task, "limited", `${llm} の今日の上限（${limit} 回）に達したので、実行しませんでした。`, calls);
    }
    await this.store.writeAs(claim, [{ table: "tasks", id: claim.taskId, data: task }]);
    log.info("モデルを呼びます", { botId: bot.id, plugin: plugin.name, model, chosenBy: answeredBy.chosenBy });

    const { signal } = lease.abort;
    const text = new TextBatcher((offset, chunk) => this.store.appendDraft(claim, offset, chunk));
    const startedAt = Date.now();
    // 前の試みが途中で落ちていたら、そのセッションは使わず、保存済みの会話から作り直す。
    const resume = claim.attempt === 1 && thread.resume?.plugin === plugin.name ? thread.resume : undefined;
    const missing = bot.tools.filter((tool) => !plugin.tools.includes(tool));
    const result = await run(plugin, {
      threadId: claim.threadId,
      model,
      systemPrompt: missing.length === 0
        ? bot.systemPrompt
        : `${bot.systemPrompt}\n\nこの回は、次の道具を使えません: ${missing.join("、")}。使ったふりをせず、必要なら使えないと書いてください。`,
      prompt: buildPrompt(messages, claim.messageIds, resume === undefined),
      tools: bot.tools.filter((tool) => plugin.tools.includes(tool)),
      ...(resume && { resume }),
      signal,
      onText: (chunk) => text.push(chunk),
    });
    lease.release();
    if (result.kind === "unavailable") this.models.forget(llm);
    await text.flush();
    if (signal.reason === "lost") throw new LostLeaseError("別の Pod がこの会話を引き取りました");

    const extra = [...calls, callRecord(claim, "conversation", plugin.name, model, result, startedAt)];
    if (result.kind === "answer") {
      const { resume: _previous, ...rest } = thread;
      const next = result.session ? { ...rest, resume: { plugin: plugin.name, ...result.session } } : rest;
      return this.end(claim, next, task, "done", result.text, extra, answeredBy);
    }
    if (signal.aborted) return this.end(claim, thread, task, "stopped", "停止しました。", extra);
    if (result.kind === "failed") log.error("モデルの呼び出しに失敗しました", { model, reason: result.reason });
    else log.warn("モデルを使えませんでした", { model, reason: reasonOf(result) });
    const why = answeredBy.reason === undefined ? "" : `\nAI が ${llm} を選んだ理由: ${answeredBy.reason}`;
    return this.end(
      claim, thread, task, result.kind === "limited" ? "limited" : "failed",
      (result.kind === "failed" ? `${llm} の呼び出しに失敗しました: ${result.reason}` : reasonOf(result, llm)) + why, extra,
    );
  }

  /** 結果のメッセージ、タスクの状態、会話の状態を一度に書き、次の指示へ進める。 */
  private async end(
    claim: Claim, thread: Thread, task: Task, state: Exclude<Task["state"], "running">, text: string, extra: NewRecord[] = [],
    answeredBy?: AnsweredBy,
  ): Promise<void> {
    const now = Date.now();
    const answered = state === "done";
    const { resume, ...rest } = thread;
    await this.store.finish(claim, [
      ...extra,
      {
        table: "messages",
        id: newId(now),
        data: { threadId: claim.threadId, role: answered ? "bot" : "notice", text, createdAt: now, taskId: claim.taskId, ...(answeredBy && { answeredBy }) },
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

/** プラグインの例外も、失敗の結果として扱う。 */
async function run(plugin: ModelPlugin, request: ModelRequest): Promise<ModelResult> {
  try {
    request.signal.throwIfAborted();
    return await plugin.run(request);
  } catch (error) {
    return { kind: "failed", reason: error instanceof Error ? error.message : String(error), usage: null, costUsd: null };
  }
}

function reasonOf(result: Exclude<ModelResult, { kind: "answer" }>, llm = "このモデル"): string {
  if (result.kind !== "limited") return result.reason;
  const until = result.resetsAt
    ? `${new Intl.DateTimeFormat("ja-JP", { dateStyle: "short", timeStyle: "short" }).format(result.resetsAt)} に戻ります。`
    : "";
  return `${llm} の利用枠を使い切りました。${until}`;
}

function callRecord(
  claim: Claim, purpose: LlmCall["purpose"], plugin: string, model: string, result: ModelResult, startedAt: number,
): NewRecord {
  return {
    table: "llm_calls",
    id: newId(),
    data: {
      threadId: claim.threadId,
      taskId: claim.taskId,
      purpose,
      plugin,
      model,
      usage: "usage" in result ? result.usage : null,
      estimatedCostUsd: "costUsd" in result ? result.costUsd : null,
      durationMs: Date.now() - startedAt,
      at: startedAt,
    },
  };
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
