import { getLogger } from "@logtape/logtape";
import type { Config } from "./config.ts";
import { personOf } from "./memory.ts";
import type { NotifierPlugin, Notice, SharedState } from "./ports.ts";
import type { Message, TaskState, Thread } from "./records.ts";
import type { RedisStore } from "./redis/store.ts";

const log = getLogger(["du-et-yourself", "core", "notices"]);

export type NoticesOptions = {
  /** 送るものがないかを見に行く間隔。1 人には、この間隔より続けては送らない。 */
  pollMs: number;
  /** 届かなかったとき、もう一度送るまでの時間。取った Pod が落ちたときに、別の Pod が取り直すまでの時間でもある。 */
  againMs: number;
  /** 起きてから送るまで待つ時間。画面を見ている人に送らないように、見ているという合図が届くのを待つ。 */
  graceMs: number;
};

const DEFAULTS: NoticesOptions = { pollMs: 1_000, againMs: 60_000, graceMs: 3_000 };

/** 一度に送る数。たまっていた分は、1 つにまとめて送る。 */
const MAX_AT_ONCE = 20;
/** これより古いものは、届かないまま捨てる。 */
const OLD_MS = 24 * 60 * 60 * 1000;
/** 「見ている」という合図が効いている時間。画面は、これより短い間隔で合図を送る。 */
const VIEWING_SECONDS = 45;
/** 届かなかったことを画面に出しておく時間。送り直すたびに延びる。 */
const PROBLEM_SECONDS = 300;
const EVENT_CHARS = 100;

type Found = { threadId: string; thread: Thread; people: string[]; text: string };

/**
 * 知らせ: 画面を開いていない人に、待っていることと終わったことを伝える。どの Pod でも動く。
 * 知らせるかもしれないことは、元の記録と一緒に Redis の中で列に並ぶ。ここでは、時刻の来たものを取り、いまも知らせることかを記録で確かめてから送る。
 * 届いたと確かめてから列から外すので、落ちることはないが、返事が途切れると 2 度届くことがある。
 */
export class Notices {
  private readonly store: RedisStore;
  private readonly config: Config;
  private readonly routes: readonly NotifierPlugin[];
  private readonly options: NoticesOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private current: Promise<unknown> = Promise.resolve();
  private stopping = false;

  constructor(store: RedisStore, config: Config, routes: readonly NotifierPlugin[], options: Partial<NoticesOptions> = {}) {
    this.store = store;
    this.config = config;
    this.routes = routes;
    this.options = { ...DEFAULTS, ...options };
    // 送る道がなければ、列にも並べない。
    store.announce(routes.map(({ name }) => name), this.options.graceMs);
  }

  start(): void {
    if (this.routes.length === 0) return;
    this.timer = setTimeout(() => {
      this.current = Promise.all(this.routes.map((route) => this.deliver(route).catch((error) => log.error("知らせを取り出せませんでした", { route: route.name, error }))))
        .finally(() => { if (!this.stopping) this.start(); });
    }, this.options.pollMs);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.timer);
    await this.current;
  }

  private async deliver(route: NotifierPlugin): Promise<void> {
    const taken = await this.store.takeNotices(route.name, this.options.againMs, MAX_AT_ONCE);
    const found = await Promise.all(taken.map((key) => this.read(key)));
    const letters = new Map<string, Notice[]>();
    for (const { threadId, thread, people, text } of found.filter((each) => each !== null)) {
      for (const person of people) {
        if (await this.isViewing(person, threadId, thread)) continue;
        letters.set(person, [...(letters.get(person) ?? []), { text, url: this.urlOf(threadId, thread) }]);
      }
    }
    const problems: string[] = [];
    for (const [person, notices] of letters) {
      try {
        if (!(await route.send(person, notices))) log.warn("知らせの届け先が決まっていない人なので、送りませんでした", { route: route.name, userId: person });
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
        log.warn("知らせが届きませんでした。後でもう一度送ります", { route: route.name, count: notices.length, error });
      }
    }
    const { shared } = this.store;
    if (problems.length > 0) return shared.set(problemKey(route.name), problems[0]!, PROBLEM_SECONDS);
    if (taken.length > 0) await this.store.dropNotices(route.name, taken);
    if (letters.size > 0) await shared.delete(problemKey(route.name));
  }

  /** いまも知らせることなら、その文と相手。答えの中身や、許可する内容は、外のサービスに残るので書かない。 */
  private async read(key: string): Promise<Found | null> {
    const [table, id] = key.split(":") as [string, string];
    const now = Date.now();
    if (table === "approvals") {
      const [approval, step] = await Promise.all([this.store.get("approvals", id), this.store.get("task_steps", id)]);
      if (approval?.state !== "waiting" || approval.expiresAt <= now) return null;
      return this.about(approval.threadId, step?.taskId, (name) => `${name}が、許可を待っています（${approval.tool}）`);
    }
    const message = await this.store.get("messages", id);
    if (!message || message.createdAt < now - OLD_MS) return null;
    const { threadId, role, taskId, event } = message;
    if (event) return this.about(threadId, undefined, (name, hidden) => (hidden ? `${name}で、${event.kind === "schedule" ? "予定" : "見張っているもの"}に動きがありました` : eventText(message)));
    const task = taskId === undefined ? null : await this.store.get("tasks", taskId);
    if (role === "notice") {
      const why = task && STOPPED[task.state];
      return why ? this.about(threadId, taskId, (name) => `${name}${why}`) : null;
    }
    // 許可を尋ねて終わった回は、許可のほうで知らせる。
    if ((await this.store.listSteps(threadId)).some((step) => step.taskId === taskId && step.approval !== undefined)) return null;
    return this.about(threadId, taskId, (name, _hidden, { lastReport }) => `${name}${lastReport?.at === message.createdAt ? REPORTED[lastReport.kind] : "に、答えが出ました"}`);
  }

  /** 区画の中の会話は、題名も中身の一部なので、Bot の名前だけにする。 */
  private async about(threadId: string, taskId: string | undefined, write: (name: string, hidden: boolean, thread: Thread) => string): Promise<Found | null> {
    const thread = await this.store.get("threads", threadId);
    if (!thread) return null;
    const bot = this.config.bots.find(({ id }) => id === thread.botId);
    const hidden = bot === undefined || bot.area !== undefined;
    return { threadId, thread, people: await this.peopleOf(thread, taskId), text: write(hidden ? `${bot?.name ?? "Bot"}の会話` : `「${thread.title}」`, hidden, thread) };
  }

  /** その回の指示を書いた人。予定や見張りから始まった回なら、会話を作った人。 */
  private async peopleOf(thread: Thread, taskId: string | undefined): Promise<string[]> {
    const task = taskId === undefined ? null : await this.store.get("tasks", taskId);
    const asked = task ? (await this.store.viewMessages(task.messageIds)).flatMap(({ author }) => author ?? []) : [];
    return asked.length > 0 ? [...new Set(asked.map(personOf))] : [personOf(thread.createdBy)];
  }

  /** スレッドの報告と許可は、チャンネルの画面にも出る。 */
  private async isViewing(person: string, threadId: string, { channelId, role }: Thread): Promise<boolean> {
    const channel = channelId !== undefined && role === "work" ? await this.store.get("channels", channelId) : null;
    const seen = await Promise.all([threadId, ...(channel ? [channel.leadThreadId] : [])].map((id) => this.store.shared.get(viewingKey(person, id))));
    return seen.some((value) => value !== null);
  }

  private urlOf(threadId: string, { channelId, role }: Thread): string {
    return `${this.config.notices?.url ?? ""}${role === "lead" ? `/channel/${channelId}` : `/chat/${threadId}`}`;
  }
}

/** 答えまで進まずに終わったわけ。利用者が止めたときは知らせない。 */
const STOPPED: Partial<Record<TaskState, string>> = {
  failed: "が、失敗して止まりました",
  limited: "が、モデルの枠切れで止まりました",
  undecided: "で、答えるモデルを選んでください",
};

const REPORTED = { done: "が終わりました", question: "から、聞きたいことがあります", blocked: "が、進められずに止まっています" };

function eventText({ event, text }: Message): string {
  const line = Array.from(text.trim().split("\n")[0]!);
  return `${event!.kind === "schedule" ? "予定" : "見張っている"}「${event!.title}」: ${line.length > EVENT_CHARS ? `${line.slice(0, EVENT_CHARS).join("")}…` : line.join("")}`;
}

const viewingKey = (person: string, threadId: string) => `viewing:${person}:${threadId}`;
const problemKey = (route: string) => `notices:problem:${route}`;

/** その人が、いまその会話の画面を見ているか。on が真の合図は、続けて届かなければ切れる。 */
export async function setViewing(shared: SharedState, person: string, threadId: string, on: boolean): Promise<void> {
  const key = viewingKey(person, threadId);
  await (on ? shared.set(key, "1", VIEWING_SECONDS) : shared.delete(key));
}

/** 知らせが届いていない道と、そのわけ。 */
export async function noticeProblems(shared: SharedState, config: Config): Promise<{ plugin: string; reason: string }[]> {
  const found = await Promise.all((config.notices?.through ?? []).map(async ({ plugin }) => ({ plugin, reason: await shared.get(problemKey(plugin)) })));
  return found.flatMap(({ plugin, reason }) => (reason === null ? [] : [{ plugin, reason }]));
}
