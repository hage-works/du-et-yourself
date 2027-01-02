import { getLogger } from "@logtape/logtape";
import type { Config } from "./config.ts";
import { Files } from "./files.ts";
import { idFrom } from "./id.ts";
import type { Message, NewRecord, Schedule, Thread, Watch } from "./records.ts";
import type { RecordVersion, RedisStore } from "./redis/store.ts";
import type { Toolbox } from "./tools.ts";
import { describeTime, nextAfter } from "./when.ts";

const log = getLogger(["du-et-yourself", "core", "rounds"]);

export type RoundsOptions = {
  /** 時刻の来たものを見に行く間隔。 */
  pollMs: number;
  /** 取った Pod が落ちたとき、別の Pod が取り直すまでの時間。 */
  againMs: number;
  /** 見張っている相手を見に行く間隔。 */
  watchMs: number;
};

const DEFAULTS: RoundsOptions = { pollMs: 5_000, againMs: 60_000, watchMs: 120_000 };

/** くり返しの予定は、これより遅れたら飛ばして次を待つ。1 回だけの予定は、遅れても始める。 */
const LATE_MS = 6 * 60 * 60 * 1000;
/** 1 つの相手の変化で、Bot を始める回数。直しては失敗する、をくり返して枠を使い切るのを止める。 */
const MAX_WAKES = 10;
/** これだけの間、何も変わらなければ見張りをやめる。 */
const QUIET_MS = 14 * 24 * 60 * 60 * 1000;
const WATCH_TIMEOUT_MS = 60_000;

type Due<T> = RecordVersion & { data: T };

/**
 * 巡回: 予定の時刻が来た会話と、見張っている相手が変わった会話の、Bot を始める。期限の過ぎたファイルも消す。どの Pod でも動く。
 * 始めることと、予定を次へ進めることを Redis の中で一度に行い、ID も時刻から決めるので、同じ回が 2 度始まることはない。
 */
export class Rounds {
  private readonly store: RedisStore;
  private readonly config: Config;
  private readonly toolbox: Toolbox;
  private readonly options: RoundsOptions;
  private readonly files: Files;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private current: Promise<unknown> = Promise.resolve();
  private readonly stopping = new AbortController();

  constructor(store: RedisStore, config: Config, toolbox: Toolbox, options: Partial<RoundsOptions> = {}, files = new Files(store)) {
    this.store = store;
    this.config = config;
    this.toolbox = toolbox;
    this.options = { ...DEFAULTS, ...options };
    this.files = files;
  }

  start(): void {
    this.timer = setTimeout(() => {
      this.current = this.round()
        .catch((error) => { if (!this.stopping.signal.aborted) log.error("予定と見張りを見に行けませんでした", { error }); })
        .finally(() => { if (!this.stopping.signal.aborted) this.start(); });
    }, this.options.pollMs);
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    clearTimeout(this.timer);
    await this.current;
  }

  /** 時刻の来たものを、なくなるまで 1 つずつ進める。 */
  private async round(): Promise<void> {
    const { signal } = this.stopping;
    await this.files.sweep().catch((error) => log.warn("期限の過ぎたファイルを消せませんでした", { error }));
    for (let due; !signal.aborted && (due = await this.store.takeDue("schedules", this.options.againMs)) !== null;) await this.fire(due);
    for (let due; !signal.aborted && (due = await this.store.takeDue("watches", this.options.watchMs)) !== null;) {
      // 相手が返事をしなくても、ほかの見張りは続ける。次の間隔で、もう一度見に行く。
      await this.look(due).catch((error) => { if (!signal.aborted) log.warn("見張っている相手を見られませんでした", { subject: due!.data.subject, error }); });
    }
  }

  private async fire(due: Due<Schedule>): Promise<void> {
    const { id, data: schedule } = due;
    const dueAt = schedule.nextAt;
    if (schedule.state !== "on" || dueAt === null) return;
    const now = Date.now();
    const once = schedule.when.repeat === "once";
    // 1 回だけの予定は、画面から先に始めたときも、それで終わる。
    const nextAt = once ? null : nextAfter(schedule.when, now);
    const moved: Schedule = { ...schedule, nextAt, state: nextAt === null ? "ended" : "on", updatedAt: now };
    const origin = await this.store.get("threads", schedule.threadId);

    if (!origin || !this.config.bots.some((bot) => bot.id === schedule.botId)) {
      await this.store.writeIf(due, [{ table: "schedules", id, data: { ...moved, nextAt: null, state: "ended" } }]);
      return log.warn("予定の会話か Bot がなくなったので、予定を終えました", { scheduleId: id });
    }
    const about = { kind: "schedule" as const, id, title: schedule.title };
    const messageId = idFrom(`${id}:${dueAt}`);
    if (!once && now - dueAt > LATE_MS) {
      const text = `${describeTime(dueAt)} に始める予定でしたが、動いていなかったので飛ばしました。次は ${describeTime(nextAt!)} です。`;
      await this.store.writeIf(due, [{ table: "schedules", id, data: moved }, note(schedule.threadId, messageId, about, text)]);
      return;
    }
    const last = schedule.lastThreadId === undefined ? undefined : (await this.store.viewThreads([schedule.lastThreadId]))[0];
    if (!once && last !== undefined && last.state !== "idle") {
      await this.store.writeIf(due, [{ table: "schedules", id, data: moved }]);
      return log.info("前の回が終わっていないので、この回は飛ばします", { scheduleId: id });
    }

    const threadId = once ? schedule.threadId : idFrom(`${id}:${dueAt}:thread`);
    const event: Message = {
      threadId, role: "event", text: schedule.prompt, createdAt: now + 1, event: about,
      ...(schedule.pick && { choice: { by: "schedule", ...schedule.pick } }),
    };
    const result = await this.store.submit(threadId, messageId, [
      ...(once ? [] : await this.newThread(schedule, origin, threadId, `${id}:${dueAt}:said`, dueAt, now)),
      { table: "schedules", id, data: { ...moved, lastAt: now, lastThreadId: threadId } },
      { table: "messages", id: messageId, data: event },
    ], "", due);
    log.info("予定を始めました", { scheduleId: id, threadId, result, lateMs: now - dueAt });
  }

  /** くり返しの回は、前の回の長い記録を引き継がないように、新しい会話で始める。頼んだときの利用者の言葉は、サーバーが写す。 */
  private async newThread(schedule: Schedule, origin: Thread, threadId: string, copyId: string, dueAt: number, now: number): Promise<NewRecord[]> {
    const said = await this.store.get("messages", schedule.messageId);
    const { createdBy, channelId } = origin;
    return [
      {
        table: "threads", id: threadId,
        data: {
          botId: schedule.botId, title: `${schedule.title} ${describeTime(dueAt)}`, createdAt: now, updatedAt: now,
          ...(createdBy && { createdBy }), ...(channelId !== undefined && { channelId, role: "work" }),
        },
      },
      ...(said ? [{
        table: "messages" as const, id: idFrom(copyId), deliver: "inbox" as const,
        data: { threadId, role: "user" as const, text: said.text, createdAt: now, copiedFrom: schedule.messageId, ...(said.author && { author: said.author }), ...(said.files && { files: said.files }) },
      }] : []),
    ];
  }

  private async look(due: Due<Watch>): Promise<void> {
    const { id, data: watch } = due;
    if (watch.state !== "on") return;
    // Bot が直している途中の変化と、許可を待っている間の変化は、まだ知らせない。ここで始めると、待っている許可が古くなる。
    const [thread] = await this.store.viewThreads([watch.threadId]);
    const now = Date.now();
    if (thread !== undefined && (thread.state !== "idle" || (thread.waitingUntil ?? 0) > now)) return;
    const about = { kind: "watch" as const, id, title: watch.title };
    const noteId = idFrom(`${id}:${due.version}`);
    const end = (text: string) => this.store.writeIf(due, [
      { table: "watches", id, data: { ...watch, state: "ended", nextAt: null, changedAt: now } }, note(watch.threadId, noteId, about, text),
    ]);
    const watcher = this.toolbox.watcher(watch.toolset);
    if (!watcher || !thread) return void (await end("見張る道具がなくなったので、見張りをやめました。"));

    const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(WATCH_TIMEOUT_MS)]);
    const seen = await watcher({ subject: watch.subject, startedAt: watch.startedAt, ...(watch.cursor !== undefined && { cursor: watch.cursor }), signal });
    if (seen.over !== undefined) return void (await end(seen.over));
    if (seen.cursor === watch.cursor) {
      if (now - watch.changedAt > QUIET_MS) await end("14 日の間、何も変わらなかったので、見張りをやめました。");
      return;
    }
    const next: Watch = { ...watch, cursor: seen.cursor, changedAt: now, nextAt: now + this.options.watchMs };
    if (seen.wake === undefined) {
      await this.store.writeIf(due, [{ table: "watches", id, data: next }, ...(seen.note === undefined ? [] : [note(watch.threadId, noteId, about, seen.note)])]);
      return;
    }
    if (watch.wakes >= MAX_WAKES) return void (await end(`${seen.wake}\n\n${MAX_WAKES} 回続けて対応したので、ここで止めました。続けるなら、もう一度頼んでください。`));
    const message: Message = { threadId: watch.threadId, role: "event", text: seen.wake, createdAt: now, event: about };
    const result = await this.store.submit(watch.threadId, noteId, [
      { table: "watches", id, data: { ...next, wakes: watch.wakes + 1 } }, { table: "messages", id: noteId, data: message },
    ], "", due);
    log.info("見張っている相手が変わったので、Bot を始めました", { subject: watch.subject, threadId: watch.threadId, result });
  }
}

/** Bot を始めずに、会話に残すこと。 */
function note(threadId: string, id: string, event: NonNullable<Message["event"]>, text: string): NewRecord {
  return { table: "messages", id, data: { threadId, role: "event", text, createdAt: Date.now(), event } };
}
