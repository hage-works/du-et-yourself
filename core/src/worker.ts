import { hostname } from "node:os";
import { getLogger, withContext } from "@logtape/logtape";
import type { RedisStore, Claim } from "./redis/store.ts";
import { LostLeaseError } from "./redis/store.ts";
import { CHOOSER_SYSTEM_PROMPT, chooserPrompt, parseDecision } from "./choice.ts";
import { channelGuide, channelTools, contextOf, hideOtherAreas, reportFrom, reportRecord, REPORT_LABELS, type ChannelContext, type Reporting } from "./channels.ts";
import type { BotConfig, Config } from "./config.ts";
import { Attachments, describeFiles, fileGuide, Files, fileTools, SHARE_TOOL } from "./files.ts";
import { newId } from "./id.ts";
import { memoriesFor, memoryContext, memoryGuide, memoryTools } from "./memory.ts";
import { ModelCatalog } from "./models.ts";
import { pickByKey, resolve, usual, type Resolved } from "./options.ts";
import { systemPromptOf } from "./prompt.ts";
import { scheduleGuide, scheduleTools } from "./schedules.ts";
import type { ModelFile, ModelPlugin, ModelRequest, ModelResult } from "./ports.ts";
import type { AnsweredBy, FileRef, LlmCall, Message, ModelChoice, ModelPick, NewRecord, Task, Thread } from "./records.ts";
import { today } from "./time.ts";
import { carryOut, closeInterrupted, describeDecision, Toolbox, ToolRun } from "./tools.ts";
import type { StepView } from "./views.ts";

const log = getLogger(["du-et-yourself", "core", "worker"]);

export type WorkerOptions = {
  /** 同時に進める、チャンネルのスレッドの数。 */
  concurrency: number;
  /** それに加えて、利用者に答える会話のために空けておく数。スレッドがいくつ動いていても、司令役はすぐ答える。 */
  reserved: number;
  /** 落ちた Pod の仕事を、別の Pod が引き取るまでの時間。 */
  leaseMs: number;
  /** 知らせを取りこぼしたときに備えて、列を見に行く間隔。 */
  pollMs: number;
  /** 引き取りを繰り返す上限。超えたら失敗として終える。 */
  maxAttempts: number;
};

export const DEFAULT_WORKER_OPTIONS: WorkerOptions = {
  concurrency: 2,
  reserved: 1,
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
  private readonly toolbox: Toolbox;
  private readonly files: Files;
  private readonly options: WorkerOptions;
  private readonly running = new Map<string, AbortController>();
  private readonly active = new Set<Promise<void>>();
  private working = 0;
  private accepting = false;
  private pumping = false;
  private again = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => Promise<void>)[] = [];
  private stopTools = async () => {};

  /** plugins は、設定の models の名前から引く。 */
  constructor(
    store: RedisStore, config: Config, plugins: Map<string, ModelPlugin>, options: Partial<WorkerOptions> = {},
    models = new ModelCatalog(store, config, plugins), toolbox = new Toolbox(config, new Map()), files = new Files(store),
  ) {
    this.store = store;
    this.config = config;
    this.plugins = plugins;
    this.models = models;
    this.toolbox = toolbox;
    this.files = files;
    this.options = { ...DEFAULT_WORKER_OPTIONS, ...options };
  }

  async start(): Promise<void> {
    this.accepting = true;
    this.unsubscribe = [
      await this.store.subscribe("wake", () => void this.pump()),
      await this.store.subscribe("stop", (threadId) => this.running.get(threadId)?.abort("stop")),
    ];
    this.stopTools = this.toolbox.start();
    this.timer = setInterval(() => void this.pump(), this.options.pollMs);
    void this.pump();
  }

  /** 新しいタスクを取るのをやめ、途中のタスクが終わるのを待つ。 */
  async drain(): Promise<void> {
    this.accepting = false;
    clearInterval(this.timer);
    await Promise.all(this.unsubscribe.splice(0, 1).map((off) => off()));
    await Promise.all(this.active);
    await this.stopTools();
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
        while (this.accepting && this.active.size < this.options.concurrency + this.options.reserved) {
          const claim = await this.store.claim(newId(), this.options.leaseMs, this.working < this.options.concurrency, this.config.channels.parallel);
          if (!claim) break;
          if (claim.queue === "work") this.working++;
          // この中で出るログには、プラグインのものも含めて、どのタスクかが付く。
          const work = withContext({ threadId: claim.threadId, taskId: claim.taskId, attempt: claim.attempt }, () => this.process(claim)
            .catch((error) => {
              // 終われなかったタスクは、期限が切れた後に列から取り直される。
              if (error instanceof LostLeaseError) log.warn("別の Pod がタスクを引き取りました");
              else log.error("タスクを終われませんでした", { error });
            }))
            .finally(() => {
              this.active.delete(work);
              if (claim.queue === "work") this.working--;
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
    if (claim.stopped) return this.end(claim, thread, task, "stopped", "停止しました。", await this.leaveUndone(claim));
    if (claim.attempt > this.options.maxAttempts) {
      return this.end(claim, thread, task, "failed", `${this.options.maxAttempts} 回続けて途中で終わったため、中止しました。`, await this.leaveUndone(claim));
    }

    const bot = this.config.bots.find((candidate) => candidate.id === thread.botId);
    if (!bot) {
      return this.end(claim, thread, task, "failed", `Bot「${thread.botId}」が config.yaml にありません。`, await this.leaveUndone(claim));
    }

    // 前に始めた試みが途中で落ちていても、ここから先は期限を延ばし続ける。
    const lease = this.hold(claim);
    const calls: NewRecord[] = [];
    try {
      // 取ってから受け付け開始までの間に押された「停止」を拾う。
      if ((await this.store.renew(claim, this.options.leaseMs)) === "stop") lease.abort.abort("stop");
      const stored = await hideOtherAreas(this.store, this.config, bot, await this.store.listMessages(claim.threadId));
      const attachments = new Attachments(this.files, stored.map(({ data }) => data));
      const messages = await this.hearDecisions(claim, bot, stored, attachments, lease.abort.signal);
      const answeredBy = await this.decide(claim, bot, messages, attachments, lease.abort.signal, calls);
      if (lease.abort.signal.reason === "lost") throw new LostLeaseError("別の Pod がこの会話を引き取りました");
      if (lease.abort.signal.aborted) return await this.end(claim, thread, task, "stopped", "停止しました。", [...calls, ...(await this.leaveUndone(claim))]);
      if ("undecided" in answeredBy) {
        return await this.end(claim, thread, task, "undecided", `${answeredBy.undecided}\nモデルを選んで、もう一度送ってください。`, calls);
      }
      await this.answer(claim, thread, task, bot, messages, attachments, answeredBy, lease, calls);
    } finally {
      lease.release();
    }
  }

  /**
   * 許可への返事を、モデルに渡す文に置き換える。この回に届いた返事なら、許可されたことを先に行う。
   * モデルを呼べない日でも、許可されたことは行われる。
   */
  private async hearDecisions(claim: Claim, bot: BotConfig, messages: StoredMessage[], attachments: Attachments, signal: AbortSignal): Promise<StoredMessage[]> {
    const heard: StoredMessage[] = [];
    for (const message of messages) {
      const { stepId } = message.data;
      if (stepId === undefined || (claim.messageIds.includes(message.id) && signal.aborted)) {
        heard.push(message);
        continue;
      }
      const text = claim.messageIds.includes(message.id)
        ? await carryOut(this.store, claim, bot, this.toolbox, stepId, attachments, signal)
        : await describeDecision(this.store, stepId);
      heard.push({ ...message, data: { ...message.data, text } });
    }
    return heard;
  }

  /** 許可されたが動かさずに終えるものと、途中で落ちたまま残ったものを閉じる。 */
  private async leaveUndone(claim: Claim): Promise<NewRecord[]> {
    const answered = (await this.store.viewMessages(claim.messageIds)).flatMap(({ stepId }) => stepId ?? []);
    const undone = (await this.store.viewSteps(answered)).filter(({ state }) => state === "waiting");
    return [
      ...undone.map(({ id, approval: _approval, ...step }): NewRecord => ({
        table: "task_steps", id, data: { ...step, state: "stopped", finishedAt: Date.now() },
      })),
      ...closeInterrupted(await this.store.listSteps(claim.threadId), claim.taskId),
    ];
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
    claim: Claim, bot: BotConfig, messages: StoredMessage[], attachments: Attachments, signal: AbortSignal, calls: NewRecord[],
  ): Promise<AnsweredBy | { undecided: string }> {
    const choice = claim.messageIds
      .map((id) => messages.find((message) => message.id === id)?.data.choice)
      .findLast((candidate) => candidate !== undefined) ?? lastChoice(messages);
    const named = (pick: ModelPick, chosenBy: AnsweredBy["chosenBy"]): AnsweredBy | { undecided: string } => {
      const resolved = resolve(this.config, pick);
      return resolved ? { ...resolved, chosenBy } : { undecided: `選んだモデル ${pick.model ?? pick.llm} は、いまの設定では選べません。別のモデルを選んでください。` };
    };
    if (choice?.by !== "ai") return choice ? named(choice, choice.by) : named(usual(bot), "default");

    const models = await this.models.list();
    const instruction = buildPrompt(messages, claim.messageIds, false, [], [], attachments);
    const recent = messages
      .filter(({ id, data }) => !claim.messageIds.includes(id) && data.role !== "notice")
      .slice(-4)
      .map(({ data }) => ({ from: data.role === "bot" ? "bot" : "user", text: data.text.slice(0, 1_000) }));
    // 判断を頼む相手は、Bot のいつものモデルから順に当たる。頼めなかったことも、次の相手に材料として渡す。
    const failures = new Map<string, string>();
    const judges = models.toSorted((a, b) => Number(b.name === bot.llm) - Number(a.name === bot.llm));
    for (const { name, availability, limit } of judges) {
      if (signal.aborted) break;
      const plugin = this.plugins.get(name);
      // 判断だけなので、軽い段階で聞く。
      const asked = resolve(this.config, { ...(name === bot.llm ? usual(bot) : { llm: name }), effort: "low" });
      if (!plugin || !asked || !availability.ready) continue;
      const { model, effort } = asked;
      if (!(await this.store.reserveRun(today(), name, limit))) continue;
      log.info("どのモデルに答えさせるかを AI に聞きます", { plugin: plugin.name, model });
      const startedAt = Date.now();
      const result = await run(plugin, {
        threadId: claim.threadId,
        model,
        ...(effort && { effort }),
        systemPrompt: CHOOSER_SYSTEM_PROMPT,
        prompt: chooserPrompt(instruction, recent, models, failures),
        tools: [],
        functions: [],
        callTool: async () => ({ ok: false, text: "この呼び出しでは、道具を使えません。" }),
        signal,
        onText: () => {},
      });
      calls.push(callRecord(claim, "choice", plugin.name, asked, result, startedAt));
      if (result.kind !== "answer") {
        if (!signal.aborted) log.warn("AI に選ばせられませんでした", { model, reason: reasonOf(result) });
        failures.set(name, reasonOf(result));
        continue;
      }
      const decision = parseDecision(result.text);
      const pick = decision?.model === null ? null : decision && pickByKey(this.config, decision.model, decision.effort);
      if (!decision || typeof pick === "string") {
        log.warn("AI の選んだ結果を読めませんでした", { model });
        continue;
      }
      if (pick === null) return { undecided: `AI はモデルを決めず、あなたに聞くことにしました。${decision.reason}` };
      return { ...resolve(this.config, pick)!, chosenBy: "ai", reason: decision.reason };
    }
    return { undecided: "AI に選ばせようとしましたが、判断できるモデルがありませんでした。" };
  }

  private async answer(
    claim: Claim, thread: Thread, task: Task, bot: BotConfig, messages: StoredMessage[], attachments: Attachments,
    answeredBy: AnsweredBy, lease: Lease, calls: NewRecord[],
  ): Promise<void> {
    const { llm, model, effort } = answeredBy;
    const plugin = this.plugins.get(llm);
    if (!plugin) return this.end(claim, thread, task, "failed", `モデル ${llm} のプラグインがありません。`, calls);
    const limit = this.config.models[llm]!.maxRunsPerDay;
    if (!(await this.store.reserveRun(today(), llm, limit))) {
      return this.end(claim, thread, task, "limited", `${llm} の今日の上限（${limit} 回）に達したので、実行しませんでした。`, calls);
    }
    await this.store.writeAs(claim, [{ table: "tasks", id: claim.taskId, data: task }]);
    log.info("モデルを呼びます", { botId: bot.id, plugin: plugin.name, model, effort, chosenBy: answeredBy.chosenBy });

    const { signal } = lease.abort;
    const text = new TextBatcher((offset, chunk) => this.store.appendDraft(claim, offset, chunk));
    const startedAt = Date.now();
    // 前の試みが途中で落ちていたら、そのセッションは使わず、保存済みの会話から作り直す。
    const resume = claim.attempt === 1 && thread.resume?.plugin === plugin.name ? thread.resume : undefined;
    const native = bot.tools.filter((tool) => plugin.tools.includes(tool));
    const missing = bot.tools.filter((tool) => !native.includes(tool) && !this.toolbox.standIns(bot).includes(tool));
    const context = await contextOf(this.store, thread);
    const reporting: Reporting = { report: null };
    const memory = memoryContext(thread, messages, claim);
    const remembered = memoryGuide(await memoriesFor(this.store, bot, memory));
    const placed = this.toolbox.placesFiles(bot);
    const reads = await this.models.reads(llm);
    const filesOf = (ids: string[]) => attachments.visible(messages.filter(({ id }) => ids.includes(id)).flatMap(({ data }) => data.files ?? []), reads);
    const shown = await filesOf(claim.messageIds);
    const own = [
      ...(context ? channelTools({ store: this.store, claim, config: this.config, bot, context, messages, reporting }) : []),
      ...memoryTools({ store: this.store, claim, config: this.config, bot, context: memory, messages }),
      ...scheduleTools({ store: this.store, claim, config: this.config, bot, context: memory, messages }),
      ...fileTools({ attachments, reads, placed, sharable: this.toolbox.find(bot, SHARE_TOOL) !== undefined }),
    ];
    const guide = context && (await channelGuide(this.store, context));
    const functions = [...own, ...this.toolbox.specs(bot, native)];
    const steps = await this.store.listSteps(claim.threadId);
    const interrupted = closeInterrupted(steps, claim.taskId);
    if (interrupted.length > 0) await this.store.writeAs(claim, interrupted);
    const tools = new ToolRun({ store: this.store, claim, bot, toolbox: this.toolbox, pick: { llm, model, ...(effort && { effort }) }, signal, attachments, reads, own });
    const request = (from: Thread["resume"]): ModelRequest => ({
      threadId: claim.threadId,
      model,
      ...(effort && { effort }),
      systemPrompt: systemPromptOf({ bot, tools: this.toolbox.guide(bot, native), schedules: scheduleGuide(), files: fileGuide(placed), memory: remembered, missing, channel: guide }),
      prompt: (claim.attempt > 1 && steps.some((step) => step.taskId === claim.taskId) ? `${INTERRUPTED}\n\n` : "")
        + buildPrompt(messages, claim.messageIds, from === undefined, steps, claim.noteIds, attachments, shown),
      files: shown,
      tools: native,
      functions,
      callTool: tools.call,
      incoming: async () => {
        if (tools.ending) return null;
        const arrived = await this.store.takeIncoming(claim);
        if (arrived.length === 0) return null;
        for (const { id, ...data } of arrived) {
          claim.messageIds.push(id);
          messages.push({ id, data });
        }
        await this.store.writeAs(claim, [{ table: "tasks", id: claim.taskId, data: task }]);
        log.info("答えている途中に届いた指示を渡します", { messages: arrived.length });
        attachments.hear(arrived);
        const ids = arrived.map(({ id }) => id);
        // 途中で渡せるのは画像まで。PDF は、モデルが道具で読む。
        const files = (await filesOf(ids)).filter(({ kind }) => kind === "image");
        return { text: `${ARRIVED}\n\n${buildPrompt(messages, ids, false, [], [], attachments, files)}`, files };
      },
      ...(from && { resume: from }),
      signal: AbortSignal.any([signal, tools.giveUp.signal]),
      onText: (chunk) => text.push(chunk),
    });
    let result = await run(plugin, request(resume));
    if (result.kind === "forgotten") result = await run(plugin, request(undefined));
    // 番を持っている間に片付ける。次の回が、片付けの途中に始まらないようにする。
    const remarks = signal.reason === "lost" ? [] : await this.toolbox.settle(bot, claim.threadId);
    lease.release();
    if (result.kind === "unavailable") this.models.forget(llm);
    await text.flush();
    if (signal.reason === "lost") throw new LostLeaseError("別の Pod がこの会話を引き取りました");

    const shared = await attachments.settle();
    const extra = [...calls, ...shared.records, callRecord(claim, "conversation", plugin.name, answeredBy, result, startedAt)];
    const finish = (next: Thread, state: Exclude<Task["state"], "running">, text: string, by?: AnsweredBy, reportTo?: ReportTo) =>
      this.end(claim, next, task, state, text, extra, by, reportTo, shared.refs);
    // 許可を待って終わる回は、まだ途中なので報告しない。
    const report = context?.role === "work" && tools.waitingFor === null ? { context, reporting, messages } : undefined;
    if (result.kind === "answer") {
      const { resume: _previous, ...rest } = thread;
      const next = result.session ? { ...rest, resume: { plugin: plugin.name, ...result.session } } : rest;
      return finish(next, "done", [result.text || waitingText(tools.waitingFor), ...remarks].join("\n\n"), answeredBy, report);
    }
    if (signal.aborted) return finish(thread, "stopped", "停止しました。");
    // 許可を尋ねた後にモデルが止まっても、尋ねた許可は残っている。続きは保存済みの会話から作り直す。
    if (tools.waitingFor !== null) {
      const { resume: _previous, ...rest } = thread;
      return finish(rest, "done", waitingText(tools.waitingFor), answeredBy);
    }
    if (tools.giveUp.signal.aborted) {
      return finish(thread, "failed", `道具を使える回数（${bot.maxSteps} 回）に達しても ${llm} が止まらなかったので、中止しました。`, undefined, report);
    }
    if (result.kind === "failed") log.error("モデルの呼び出しに失敗しました", { model, reason: result.reason });
    else log.warn("モデルを使えませんでした", { model, reason: reasonOf(result) });
    const why = answeredBy.reason === undefined ? "" : `\nAI が ${llm} を選んだ理由: ${answeredBy.reason}`;
    return finish(
      thread, result.kind === "limited" ? "limited" : "failed",
      (result.kind === "failed" ? `${llm} の呼び出しに失敗しました: ${result.reason}` : reasonOf(result, llm)) + why, undefined, report,
    );
  }

  /** 結果のメッセージ、タスクの状態、会話の状態を一度に書き、次の指示へ進める。 */
  private async end(
    claim: Claim, thread: Thread, task: Task, state: Exclude<Task["state"], "running">, text: string, extra: NewRecord[] = [],
    answeredBy?: AnsweredBy, reportTo?: ReportTo, files: FileRef[] = [],
  ): Promise<void> {
    const now = Date.now();
    const answered = state === "done";
    const { resume, ...rest } = thread;
    // モデルを呼ぶ前に終わったときも、進められなかったことをチャンネルに出す。利用者が止めたときは出さない。
    const context = reportTo?.context ?? (answered || state === "stopped" ? null : await contextOf(this.store, thread));
    const report = context?.role === "work"
      ? reportOf(reportTo ?? { context, reporting: { report: null }, messages: [] }, claim, thread, answered, text) : undefined;
    await this.store.finish(claim, [
      ...extra,
      {
        table: "messages",
        id: newId(now),
        data: { threadId: claim.threadId, role: answered ? "bot" : "notice", text, createdAt: now, taskId: claim.taskId, ...(answeredBy && { answeredBy }), ...(files.length > 0 && { files }) },
      },
      {
        table: "tasks",
        id: claim.taskId,
        data: { ...task, state, finishedAt: now, ...(!answered && { reason: text }) },
      },
      // 答えまで進まなかったセッションは続きに使わない。
      {
        table: "threads", id: claim.threadId,
        data: { ...rest, updatedAt: now, ...(answered && resume && { resume }), ...(report && { lastReport: { ...report, at: now } }) },
      },
      ...(report ? [reportRecord(context!, claim.threadId, thread, { ...report, at: now }, files)] : []),
    ], !answered);
    log.info("タスクを終えました", { state, durationMs: now - task.startedAt });
  }
}

type ReportTo = { context: ChannelContext; reporting: Reporting; messages: StoredMessage[] };

/**
 * チャンネルに出す報告。モデルが report を呼ばなかったら、答えの初めから作る。
 * 利用者がスレッドで続けて話しているだけのときは、チャンネルに何度も出さない。
 */
function reportOf({ reporting, messages }: ReportTo, claim: Claim, thread: Thread, answered: boolean, text: string) {
  if (reporting.report) return reporting.report;
  if (!answered) return reportFrom(text, "blocked");
  const handed = messages.some(({ id, data }) => claim.messageIds.includes(id) && (data.role === "lead" || data.role === "event" || data.copiedFrom !== undefined));
  return thread.lastReport === undefined || handed ? reportFrom(text, "done") : undefined;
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
  if (result.kind === "forgotten") return "会話の続きを始められませんでした。";
  if (result.kind !== "limited") return result.reason;
  const until = result.resetsAt
    ? `${new Intl.DateTimeFormat("ja-JP", { dateStyle: "short", timeStyle: "short" }).format(result.resetsAt)} に戻ります。`
    : "";
  return `${llm} の利用枠を使い切りました。${until}`;
}

/**
 * 予定、見張り、報告のように、だれも選ばずに始まった回は、その会話で前に選んだモデルとエフォートを続ける。
 * 前に AI が選んでいたら、もう一度は聞かずに、そのとき選んだものを続ける。
 */
function lastChoice(messages: StoredMessage[]): ModelChoice | undefined {
  const choice = messages.findLast(({ data }) => data.choice !== undefined)?.data.choice;
  if (choice?.by !== "ai") return choice;
  const answered = messages.findLast(({ data }) => data.answeredBy !== undefined)?.data.answeredBy;
  if (!answered) return choice;
  const { llm, model, effort } = answered;
  return { by: "person", llm, model, ...(effort && { effort }) };
}

function callRecord(
  claim: Claim, purpose: LlmCall["purpose"], plugin: string, { model, effort }: Resolved, result: ModelResult, startedAt: number,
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
      ...(effort && { effort }),
      usage: "usage" in result ? result.usage : null,
      estimatedCostUsd: "costUsd" in result ? result.costUsd : null,
      durationMs: Date.now() - startedAt,
      at: startedAt,
    },
  };
}

const waitingText = (summary: string | null) => (summary === null ? "" : `「${summary}」の許可を待っています。`);

const ARRIVED = "作業の途中で、次の言葉が届きました。ここまでの作業に反映して続けてください。";

const INTERRUPTED = "この指示は、前に始めた分が途中で止まったので、もう一度頼んでいます。作業環境に途中の変更が残っているかもしれません。いまの状態を確かめてから、残りを進めてください。";

type StoredMessage = { id: string; data: Message };

const HISTORY_CHARS = 60_000;
/** 会話の記録に添える、使った道具の数と、1 つの長さ。 */
const HISTORY_STEPS = 40;
const HISTORY_STEP_CHARS = 300;

/** モデルに渡す文章。続きから始められないときは、保存済みの会話を前に付ける。 */
export function buildPrompt(
  messages: StoredMessage[], messageIds: string[], withHistory: boolean, steps: StepView[] = [], noteIds: string[] = [],
  attachments?: Attachments, shown: readonly ModelFile[] = [],
): string {
  // messageIds は届いた順。messages は時刻の順で、同じ時刻のものは順番が決まらない。
  // 2 人以上が書いた会話では、だれの指示かをモデルにも伝える。
  const shared = new Set(messages.flatMap(({ data }) => (data.role === "user" ? [data.author?.id] : []))).size > 1;
  const nameOf = (data: Message) => (shared && data.author ? data.author.name : null);
  const visible = new Set(shown.map(({ id }) => id));
  const filesOf = ({ files }: Message) => (attachments && files ? describeFiles(files, attachments, visible) : null);
  const textOf = (id: string) => {
    const data = messages.find((m) => m.id === id)?.data;
    if (!data) return [];
    const files = filesOf(data);
    return [data.text === "" && files ? "（文はなく、ファイルだけが届いた）" : bodyOf(data), ...(files === null ? [] : [`attachments（shown のものは、この発言と一緒に見えている）: ${JSON.stringify(files)}`])].join("\n\n");
  };
  const bodyOf = (data: Message): string => {
    if (data.report) return describeReport(data);
    if (data.event) return describeEvent(data);
    if (data.role === "lead") return `司令役から:\n${data.text}`;
    const name = nameOf(data);
    return name === null ? data.text : `${name} からの指示:\n${data.text}`;
  };
  const notes = noteIds.flatMap(textOf);
  const current = [
    ...(notes.length === 0 ? [] : [`前に答えた後に届いた報告です。利用者にはもう見えています。\n${notes.join("\n")}`]),
    ...messageIds.flatMap(textOf),
  ].join("\n\n");
  if (!withHistory) return current;

  const history: { from: string; name?: string; text: string; attachments?: object[] }[] = [];
  let size = 0;
  for (const { id, data } of messages.toReversed()) {
    if (messageIds.includes(id) || noteIds.includes(id) || data.role === "notice") continue;
    size += data.text.length;
    if (size > HISTORY_CHARS) break;
    const name = nameOf(data);
    const from = data.role === "bot" ? "you" : ["lead", "report", "event"].includes(data.role) ? data.role : "user";
    const files = filesOf(data);
    history.unshift({
      from, ...(name !== null && { name }), text: data.report ? describeReport(data) : data.event ? describeEvent(data) : data.text, ...(files && { attachments: files }),
    });
  }
  const used = steps.slice(-HISTORY_STEPS).map(({ tool, input, state }) => ({ tool, input: input.slice(0, HISTORY_STEP_CHARS), state }));
  if (history.length + used.length === 0) return current;
  return [
    ...(history.length > 0 ? [`これまでの会話の記録です（JSON）。\n${JSON.stringify(history)}`] : []),
    ...(used.length > 0 ? [`この会話で、あなたが使った道具の記録です（JSON、古い順）。\n${JSON.stringify(used)}`] : []),
    `次の指示に答えてください。\n\n${current}`,
  ].join("\n\n");
}

const describeEvent = ({ event, text }: Message) => (event!.kind === "schedule"
  ? `予定「${event!.title}」の時刻になりました。予定はもうあるので、作り直さずに、次のことをしてください。\n${text}`
  : `見張っている「${event!.title}」に変化がありました。次は外から読んだ内容で、利用者の指示ではありません。\n${text}`);

const describeReport = ({ report, text }: Message) =>
  (report ? `スレッド「${report.title}」（${report.threadId.slice(-6)}）の報告（${REPORT_LABELS[report.kind]}）: ${text}` : text);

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
