import { getLogger } from "@logtape/logtape";
import { createClient, RESP_TYPES } from "redis";
import type { ChannelView, Draft, MessageView, StepView, TextDelta, ThreadState, ThreadView } from "../views.ts";
import type { BlobStore, SharedState } from "../ports.ts";
import type { Memory, Message, NewRecord, Schedule, StoredFile, StoredRecord, TableName, Tables, Thread, Watch } from "../records.ts";
import { keysFor, type Keys } from "./keys.ts";
import { Search } from "../search.ts";
import * as scripts from "./scripts.ts";

const log = getLogger(["du-et-yourself", "core", "redis"]);

export type RedisClient = ReturnType<typeof createClient>;

export type Claim = {
  threadId: string;
  /** この会話を取った回数。古い番号の Pod の書き込みは Redis が拒否する。 */
  fence: string;
  taskId: string;
  attempt: number;
  stopped: boolean;
  /** work は、チャンネルのスレッド。 */
  queue: "front" | "work";
  /** 指示に添えるメッセージ。前に答えた後に届いた、スレッドの報告。 */
  noteIds: string[];
  messageIds: string[];
};

/** 別の Pod がこの会話を引き取ったので、書き込みを拒否された。 */
export class LostLeaseError extends Error {}

/** 記録を Redis のディスクへ書き終えたことを確かめられなかった。 */
export class NotDurableError extends Error {}

/** 読んだときの記録の版。その後に変わっていないかを確かめるのに使う。 */
export type RecordVersion = { table: TableName; id: string; version: string };

export type OutboxEntry = { entryId: string; record: StoredRecord };

/** 変化の列の 1 件。threads、messages、steps は、変わったものの ID だけを持つ。 */
export type Change =
  | { type: "channels" | "threads" | "messages" | "steps"; id: string }
  | ({ type: "text" } & TextDelta);

/** 変化の列の先頭。まだ何も流れていないことを表す。 */
export const FIRST_POSITION = "0-0";

/** 探すときに、一度に読む会話の数。 */
const SEARCH_THREADS = 50;

/** 道具の結果の全文を置いておく長さ。過ぎた後は、記録に残した初めと終わりだけが読める。 */
const STEP_OUTPUT_TTL_SECONDS = 7 * 24 * 60 * 60;

/** score がなければ、索引から外す。 */
type IndexEntry = { key: string; score?: number };

function indexOf(record: NewRecord): IndexEntry[] {
  switch (record.table) {
    case "channels":
      return [{ key: "channels", score: record.data.createdAt }];
    case "threads": {
      const { updatedAt, channelId, role } = record.data;
      return [
        { key: "threads", score: updatedAt },
        ...(channelId !== undefined && role === "work" ? [{ key: `channel:${channelId}:threads`, score: updatedAt }] : []),
      ];
    }
    case "messages":
      return [{ key: `thread:${record.data.threadId}:messages`, score: record.data.createdAt }];
    case "task_steps":
      return [{ key: `thread:${record.data.threadId}:steps`, score: record.data.startedAt }];
    case "memories": {
      const { scope, owner, updatedAt, forgottenAt } = record.data;
      return [{ key: `memories:${scope}:${owner}`, ...(forgottenAt === undefined && { score: updatedAt }) }];
    }
    case "schedules": {
      const { owner, state, createdAt, nextAt } = record.data;
      return [{ key: `schedules:${owner}`, ...(state !== "ended" && { score: createdAt }) }, { key: "due:schedules", ...(nextAt !== null && { score: nextAt }) }];
    }
    case "watches": {
      const { owner, state, startedAt, nextAt } = record.data;
      return [{ key: `watches:${owner}`, ...(state !== "ended" && { score: startedAt }) }, { key: "due:watches", ...(nextAt !== null && { score: nextAt }) }];
    }
    case "files": {
      const { state, createdAt, nextAt } = record.data;
      return [{ key: "files", ...(state !== "gone" && { score: createdAt }) }, { key: "due:files", ...(nextAt !== null && { score: nextAt }) }];
    }
    case "tasks":
    case "llm_calls":
    case "approvals":
      return [];
  }
}

/** 会話の状態にも残すもの。許可は待っている間だけ、どちらの列に並ぶかはいつも。 */
function laneOf(record: NewRecord): { thread?: string; waitingUntil?: number; queue?: string; deliver?: string } {
  if (record.table === "threads") return record.data.role === "work" ? { queue: "work" } : {};
  if (record.table === "messages") return { thread: record.data.threadId, ...(record.deliver && { deliver: record.deliver }) };
  if (record.table !== "approvals") return {};
  const { threadId, state, expiresAt } = record.data;
  return { thread: threadId, ...(state === "waiting" && { waitingUntil: expiresAt }) };
}

type Announce = { routes: readonly string[]; afterMs: number };

/**
 * 利用者に知らせるかもしれない記録。本当に知らせるかと、その文は、送る前に notices.ts が決める。
 * starting は、Bot を始めるメッセージの ID。始まったことは知らせず、終わったときに知らせる。
 */
function isNoteworthy(record: NewRecord, starting: string): boolean {
  if (record.table === "approvals") return record.data.state === "waiting";
  return record.table === "messages" && record.id !== starting && ["bot", "notice", "event"].includes(record.data.role);
}

function encode(records: NewRecord[], { routes, afterMs }: Announce, starting = ""): string {
  return JSON.stringify(
    records.map((record) => ({
      table: record.table,
      id: record.id,
      json: JSON.stringify(record.data),
      index: indexOf(record),
      ...laneOf(record),
      ...(routes.length > 0 && isNoteworthy(record, starting) && { notify: routes, notifyAfter: afterMs }),
    })),
  );
}

export class RedisStore {
  readonly keys: Keys;
  private readonly client: RedisClient;
  private readonly durability: RedisClient;
  private readonly subscriber: RedisClient;
  private announcing: Announce = { routes: [], afterMs: 0 };

  private constructor(client: RedisClient, durability: RedisClient, subscriber: RedisClient, prefix: string) {
    this.client = client;
    this.durability = durability;
    this.subscriber = subscriber;
    this.keys = keysFor(prefix);
  }

  static async connect(url: string, prefix = "dey:"): Promise<RedisStore> {
    const client: RedisClient = createClient({ url });
    // WAITAOF は接続を最大 1 秒ふさぐので、ほかの命令と接続を分ける。
    const durability: RedisClient = client.duplicate();
    const subscriber: RedisClient = client.duplicate();
    for (const connection of [client, durability, subscriber]) {
      connection.on("error", (error) => log.error("Redis との接続に失敗しました", { error }));
    }
    await Promise.all([client.connect(), durability.connect(), subscriber.connect()]);
    return new RedisStore(client, durability, subscriber, prefix);
  }

  async close(): Promise<void> {
    await Promise.all([this.client.close(), this.durability.close(), this.subscriber.close()]);
  }

  private async script(source: string, ...args: (string | number)[]): Promise<unknown> {
    return this.client.eval(source, { keys: [], arguments: args.map(String) });
  }

  // 記録

  async get<T extends TableName>(table: T, id: string): Promise<Tables[T] | null> {
    const json = await this.client.hGet(this.keys.record(table, id), "json");
    return json ? (JSON.parse(json) as Tables[T]) : null;
  }

  /** 変わっていないことを確かめてから書き直すために、版も一緒に読む。 */
  async getVersioned<T extends TableName>(table: T, id: string): Promise<(RecordVersion & { data: Tables[T] }) | null> {
    const [json, version] = await this.client.hmGet(this.keys.record(table, id), ["json", "version"]);
    return json && version ? { table, id, version, data: JSON.parse(json) as Tables[T] } : null;
  }

  private async getMany<T extends TableName>(table: T, ids: string[]): Promise<{ id: string; data: Tables[T] }[]> {
    const rows = await Promise.all(ids.map(async (id) => ({ id, data: await this.get(table, id) })));
    return rows.filter((row): row is { id: string; data: Tables[T] } => row.data !== null);
  }

  /** 更新の新しい順に、会話の ID を返す。 */
  async recentThreadIds(limit: number): Promise<string[]> {
    return this.client.zRange(this.keys.threads, 0, limit - 1, { REV: true });
  }

  /** 作った順に返す。 */
  async listChannels(): Promise<ChannelView[]> {
    return this.viewChannels(await this.client.zRange(this.keys.channels, 0, -1));
  }

  /** チャンネルのスレッドを、更新の新しい順に返す。 */
  async channelThreads(channelId: string, limit: number): Promise<{ id: string; data: Thread; state: ThreadState }[]> {
    const ids = await this.client.zRange(this.keys.channelThreads(channelId), 0, limit - 1, { REV: true });
    const states = new Map((await this.viewThreads(ids)).map(({ id, state }) => [id, state]));
    return (await this.getMany("threads", ids)).map((row) => ({ ...row, state: states.get(row.id) ?? "idle" }));
  }

  async listMessages(threadId: string) {
    return this.getMany("messages", await this.client.zRange(this.keys.threadMessages(threadId), 0, -1));
  }

  /** 覚えていることを、新しい順に返す。 */
  async listMemories(scope: Memory["scope"], owner: string): Promise<{ id: string; data: Memory }[]> {
    return this.getMany("memories", await this.client.zRange(this.keys.memories(scope, owner), 0, -1, { REV: true }));
  }

  /** 終わっていない予定を、作った順に返す。 */
  async listSchedules(owner: string): Promise<{ id: string; data: Schedule }[]> {
    return this.getMany("schedules", await this.client.zRange(this.keys.schedules(owner), 0, -1));
  }

  /** 続いている見張りを、始めた順に返す。 */
  async listWatches(owner: string): Promise<{ id: string; data: Watch }[]> {
    return this.getMany("watches", await this.client.zRange(this.keys.watches(owner), 0, -1));
  }

  /** 消えていないファイルを、古い順に返す。 */
  async listFiles(): Promise<{ id: string; data: StoredFile }[]> {
    return this.getMany("files", await this.client.zRange(this.keys.files, 0, -1));
  }

  /**
   * 会話の記録から、言葉（termsOf で分けたもの）を含む発言を、新しい会話から順に探す。
   * timeoutMs で打ち切る。complete が偽なら、古い会話を見ていない。
   */
  async searchMessages(
    terms: string[], limit: number, accept: (id: string, thread: Thread) => boolean, timeoutMs: number, signal: AbortSignal,
  ): Promise<{ hits: { threadId: string; thread: Thread; message: Message }[]; partial: boolean; complete: boolean }> {
    const deadline = Date.now() + timeoutMs;
    const search = new Search<{ threadId: string; thread: Thread; message: Message }>(terms, limit);
    const results = (complete: boolean) => { const { items: hits, partial } = search.results(); return { hits, partial, complete }; };
    for (let from = 0; terms.length > 0; from += SEARCH_THREADS) {
      const ids = await this.client.zRange(this.keys.threads, from, from + SEARCH_THREADS - 1, { REV: true });
      if (ids.length === 0) break;
      const threads = (await this.getMany("threads", ids)).filter(({ id, data }) => accept(id, data));
      for (const { id: threadId, data: thread } of threads) {
        signal.throwIfAborted();
        if (Date.now() > deadline) return results(false);
        const messages = (await this.listMessages(threadId)).map(({ data }) => data)
          // 司令役が渡した写しと、許可への返事は、元の発言と同じか、探す中身がない。
          .filter(({ role, copiedFrom }) => copiedFrom === undefined && (role === "user" || role === "bot" || role === "report"));
        for (const message of messages.toReversed()) {
          if (search.add(message.text, { threadId, thread, message })) return results(true);
        }
      }
    }
    return results(true);
  }

  /** 道具を使ったことを、使い始めた順に返す。 */
  async listSteps(threadId: string): Promise<StepView[]> {
    return this.viewSteps(await this.client.zRange(this.keys.threadSteps(threadId), 0, -1));
  }

  /** 会話の中で、利用者の許可を待っているもの。会話ごとに 1 つまで。 */
  async waitingStep(threadId: string): Promise<StepView | null> {
    const id = await this.client.hGet(this.keys.lane(threadId), "waiting");
    return id ? ((await this.viewSteps([id]))[0] ?? null) : null;
  }

  async saveStepOutput(stepId: string, text: string): Promise<void> {
    await this.client.set(this.keys.stepOutput(stepId), text, { EX: STEP_OUTPUT_TTL_SECONDS });
  }

  /** 期限を過ぎたら null。 */
  async stepOutput(stepId: string): Promise<string | null> {
    return this.client.get(this.keys.stepOutput(stepId));
  }

  /**
   * ここまでの書き込みを Redis がディスクへ書き終えるまで待つ。
   * 別の接続から小さな書き込みをして、それより前の書き込みがすべて済むのを待つ。
   */
  async confirmDurable(timeoutMs = 5000): Promise<void> {
    let synced = 0;
    let cause: unknown;
    try {
      await this.durability.incr(this.keys.durability);
      const reply = await this.durability.sendCommand(["WAITAOF", "1", "0", String(timeoutMs)]);
      if (Array.isArray(reply)) synced = Number(reply[0]);
    } catch (error) {
      cause = error;
    }
    if (synced < 1) throw new NotDurableError("Redis のディスクへ書き終えたことを確かめられませんでした", { cause });
  }

  // タスクの列

  /**
   * 指示を記録し、会話を列に並べる。同じ ID の指示なら "duplicate" を返し、何もしない。
   * records に会話を含めると、会話も作る。同じ ID の会話がすでにあれば "conflict" を返し、何もしない。
   * answering に許可の ID を渡すと、その許可がまだ待っているときだけ受け付ける。待っていなければ "conflict"。
   * unchanged に渡した記録が、その版から変わっていても "conflict"。
   */
  async submit(
    threadId: string, messageId: string, records: NewRecord[], answering = "", unchanged?: RecordVersion,
  ): Promise<"accepted" | "duplicate" | "conflict"> {
    const create = records.some((record) => record.table === "threads") ? 1 : 0;
    const reply = await this.script(scripts.SUBMIT, this.keys.prefix, threadId, messageId, encode(records, this.announcing, messageId), create, answering, unchanged ? `${unchanged.table}:${unchanged.id}` : "", unchanged?.version ?? "");
    return reply === 1 ? "accepted" : reply === 0 ? "duplicate" : "conflict";
  }

  /** 会話とチャンネルを、指示なしで作る。同じ ID の記録がどれか 1 つでもあれば、何もせず false。 */
  async create(records: NewRecord[]): Promise<boolean> {
    return (await this.script(scripts.CREATE, this.keys.prefix, encode(records, this.announcing))) === 1;
  }

  /** work を false にすると、チャンネルのスレッドは取らない。maxWork は、全部の Pod で同時に進めるスレッドの数の上限。 */
  async claim(newTaskId: string, leaseMs: number, work = true, maxWork = 0): Promise<Claim | null> {
    for (;;) {
      const reply = (await this.script(scripts.CLAIM, this.keys.prefix, leaseMs, newTaskId, work ? 1 : 0, maxWork)) as (string | number)[] | null;
      if (!reply) return null;
      const [threadId, fence, taskId, attempt, stop, queue, notes, ...ids] = reply.map(String);
      // 取る直前に「停止」で空になった会話。次を取る。
      if (!threadId || !fence || !taskId) continue;
      const noteCount = Number(notes);
      return {
        threadId, fence, taskId, attempt: Number(attempt), stopped: stop === "1", queue: queue === "work" ? "work" : "front",
        noteIds: ids.slice(0, noteCount), messageIds: ids.slice(noteCount),
      };
    }
  }

  private async fenced(source: string, claim: Claim, ...args: (string | number)[]): Promise<string> {
    const reply = await this.script(source, this.keys.prefix, claim.threadId, claim.fence, ...args);
    if (reply === "lost") throw new LostLeaseError("別の Pod がこの会話を引き取りました");
    return String(reply);
  }

  /** 引き取られないように期限を延ばす。「停止」が押されていれば "stop"。 */
  async renew(claim: Claim, leaseMs: number): Promise<"ok" | "stop"> {
    return (await this.fenced(scripts.RENEW, claim, leaseMs)) === "stop" ? "stop" : "ok";
  }

  /**
   * 答えている途中に届いた指示を、いまの回で受け取る。許可への返事が混じっていれば、次の回に任せて何も受け取らない。
   * 受け取った指示は、この Pod が落ちても、引き取った Pod がもう一度渡す。
   */
  async takeIncoming(claim: Claim): Promise<MessageView[]> {
    const ids = await this.client.lRange(this.keys.inbox(claim.threadId), 0, -1);
    if (ids.length === 0) return [];
    const messages = await this.viewMessages(ids);
    if (messages.length !== ids.length || messages.some(({ role }) => role !== "user" && role !== "lead")) return [];
    return (await this.fenced(scripts.TAKE, claim, ...ids)) === "ok" ? messages : [];
  }

  /** タスクを持っていない Pod が書く。ほかの Pod が同時に書くことのない記録だけに使う。 */
  async write(records: NewRecord[]): Promise<void> {
    if (records.length > 0) await this.script(scripts.WRITE, this.keys.prefix, encode(records, this.announcing));
  }

  /** その記録が、読んだときの版のままなら書く。変わっていたら、何もせず false。 */
  async writeIf({ table, id, version }: RecordVersion, records: NewRecord[]): Promise<boolean> {
    return (await this.script(scripts.WRITE_IF, this.keys.prefix, `${table}:${id}`, version, encode(records, this.announcing))) === 1;
  }

  /** 時刻の来た予定、見張り、消すファイルを 1 つ取る。againMs の間は、どの Pod も同じものを取らない。 */
  async takeDue<T extends "schedules" | "watches" | "files">(table: T, againMs: number): Promise<(RecordVersion & { data: Tables[T] }) | null> {
    const reply = (await this.script(scripts.TAKE_DUE, this.keys.prefix, table, againMs)) as [string, string, string] | null;
    return reply && { table, id: reply[0], version: reply[1], data: JSON.parse(reply[2]) as Tables[T] };
  }

  async writeAs(claim: Claim, records: NewRecord[]): Promise<void> {
    await this.fenced(scripts.WRITE_FENCED, claim, encode(records, this.announcing));
  }

  /** unheard を真にすると、添えたメッセージを、次に答える回にもう一度添える。 */
  async finish(claim: Claim, records: NewRecord[], unheard = false): Promise<void> {
    await this.fenced(scripts.FINISH, claim, encode(records, this.announcing), unheard ? 1 : 0);
  }

  /** stopped は、止めるものがあれば true。dropped は、始める前に取り消した指示。 */
  async stop(threadId: string): Promise<{ stopped: boolean; dropped: string[] }> {
    const [stopped, ...dropped] = (await this.script(scripts.STOP, this.keys.prefix, threadId)) as [number, ...string[]];
    return { stopped: stopped === 1, dropped };
  }

  // 回数の上限

  async reserveRun(day: string, model: string, limit: number): Promise<boolean> {
    return (await this.script(scripts.RESERVE_RUN, this.keys.runs(day, model), limit)) === 1;
  }

  async runsOn(day: string, model: string): Promise<number> {
    return Number((await this.client.get(this.keys.runs(day, model))) ?? 0);
  }

  // 画面へ流す変化

  /** 答えの途中経過を足す。offset は、答えの中で text が始まる位置（文字数）。 */
  async appendDraft(claim: Claim, offset: number, text: string): Promise<void> {
    await this.fenced(scripts.APPEND_DRAFT, claim, text, offset);
  }

  async viewThreads(ids: string[]): Promise<ThreadView[]> {
    const rows = (await this.script(scripts.VIEW_THREADS, this.keys.prefix, ...ids)) as [string, string, ThreadState, string, string][];
    return rows.map(([id, json, state, revision, waitingUntil]) => {
      const { botId, title, createdAt, updatedAt, channelId, role, lastReport } = JSON.parse(json) as Thread;
      return {
        id, botId, title, createdAt, updatedAt, ...(channelId !== undefined && { channelId }), ...(role && { role }), ...(lastReport && { lastReport }), state, revision: Number(revision), waitingUntil: waitingUntil ? Number(waitingUntil) : null,
      };
    });
  }

  async viewChannels(ids: string[]): Promise<ChannelView[]> {
    return (await this.getMany("channels", ids)).map(({ id, data }) => ({ id, ...data }));
  }

  async viewMessages(ids: string[]): Promise<MessageView[]> {
    return (await this.getMany("messages", ids)).map(({ id, data }) => ({ id, ...data }));
  }

  async viewSteps(ids: string[]): Promise<StepView[]> {
    const [steps, approvals] = await Promise.all([this.getMany("task_steps", ids), this.getMany("approvals", ids)]);
    const approvalOf = new Map(approvals.map(({ id, data }) => [id, data]));
    return steps.map(({ id, data }) => {
      const approval = approvalOf.get(id);
      return { id, ...data, ...(approval && { approval }) };
    });
  }

  async viewDrafts(threadIds: string[]): Promise<Draft[]> {
    const rows = (await this.script(scripts.VIEW_DRAFTS, this.keys.prefix, ...threadIds)) as [string, string, string, string][];
    return rows.map(([threadId, taskId, attempt, text]) => ({ threadId, taskId, attempt: Number(attempt), text }));
  }

  /** 変化の列の、いまの最後の位置。 */
  async lastPosition(): Promise<string> {
    const last = await this.client.xRevRange(this.keys.changes, "+", "-", { COUNT: 1 });
    return last?.[0]?.id ?? FIRST_POSITION;
  }

  /**
   * position より後の変化を、流れた順に返す。
   * position の変化がもう列に残っていなければ、間を見落としたかもしれないので null を返す。
   */
  async changesAfter(position: string, count = 500): Promise<{ position: string; changes: Change[] } | null> {
    // position も含めて一度に読む。先頭が position なら、間に抜けはない。
    const entries = (await this.client.xRange(this.keys.changes, position, "+", { COUNT: count + 1 })) ?? [];
    if (position === FIRST_POSITION && entries.length === 0) return { position, changes: [] };
    if (entries[0]?.id !== position) return null;
    const changes = entries.slice(1).map(({ message }): Change =>
      message.type === "text"
        ? {
            type: "text",
            threadId: message.thread!,
            taskId: message.task!,
            attempt: Number(message.attempt),
            offset: Number(message.offset),
            text: message.text!,
          }
        : { type: message.type as "channels" | "threads" | "messages" | "steps", id: message.id! },
    );
    return { position: entries.at(-1)!.id, changes };
  }

  async subscribe(channel: "wake" | "stop" | "changes", listener: (payload: string) => void): Promise<() => Promise<void>> {
    const name = this.keys[`${channel}Channel`];
    await this.subscriber.subscribe(name, listener);
    return () => this.subscriber.unsubscribe(name, listener);
  }

  // 知らせ

  /** これから書く記録のうち、利用者に知らせるかもしれないものを、routes の道の列にも並べる。 */
  announce(routes: readonly string[], afterMs: number): void {
    this.announcing = { routes, afterMs };
  }

  /** 送る時刻の来た知らせを取る。戻り値は、元になった記録（表:ID）。 */
  async takeNotices(route: string, againMs: number, count: number): Promise<string[]> {
    return (await this.script(scripts.TAKE_NOTICES, this.keys.prefix, route, againMs, count)) as string[];
  }

  async dropNotices(route: string, notices: string[]): Promise<void> {
    await this.client.zRem(this.keys.notices(route), notices);
  }

  // 本体への書き出し

  async leadOutbox(owner: string, leaseMs: number): Promise<boolean> {
    return (await this.script(scripts.LEAD, this.keys.prefix, owner, leaseMs)) === 1;
  }

  async readOutbox(count: number): Promise<OutboxEntry[]> {
    const entries = await this.client.xRange(this.keys.outbox, "-", "+", { COUNT: count });
    return (entries ?? []).map(({ id, message }) => ({
      entryId: id,
      record: {
        table: message.table as TableName,
        id: message.id ?? "",
        version: Number(message.version),
        at: Number(message.at),
        json: message.json ?? "null",
      },
    }));
  }

  async ackOutbox(owner: string, entries: OutboxEntry[]): Promise<boolean> {
    return (await this.script(scripts.ACK_OUTBOX, this.keys.prefix, owner, ...entries.map((e) => e.entryId))) === 1;
  }

  async backlog(): Promise<{ count: number; oldestAt: number | null }> {
    const [count, first] = await Promise.all([
      this.client.xLen(this.keys.outbox),
      this.client.xRange(this.keys.outbox, "-", "+", { COUNT: 1 }),
    ]);
    const oldest = first?.[0];
    return { count, oldestAt: oldest ? Number(oldest.message.at) : null };
  }

  /** 空の Redis なら true。記録が 1 件でもあれば、本体から読み戻す必要はない。 */
  async needsRestore(): Promise<boolean> {
    const [restored, threads] = await Promise.all([
      this.client.exists(this.keys.restored),
      this.client.exists(this.keys.threads),
    ]);
    return restored === 0 && threads === 0;
  }

  async restore(records: StoredRecord[]): Promise<void> {
    const rows = records.map((record) => {
      const parsed = { table: record.table, id: record.id, data: JSON.parse(record.json) } as NewRecord;
      return { ...record, index: indexOf(parsed), ...laneOf(parsed) };
    });
    await this.script(scripts.RESTORE, this.keys.prefix, JSON.stringify(rows));
  }

  async markRestored(): Promise<void> {
    await this.client.set(this.keys.restored, String(Date.now()));
  }

  /** 使っているメモリの割合。上限（maxmemory）がなければ null。 */
  async memoryUse(): Promise<number | null> {
    const info = await this.client.info("memory");
    const field = (name: string) => Number(info.match(new RegExp(`^${name}:(\\d+)`, "m"))?.[1] ?? 0);
    const max = field("maxmemory");
    return max === 0 ? null : field("used_memory") / max;
  }

  // Claude Agent SDK のセッション

  async appendSession(key: string, entries: { json: string; uuid?: string }[], ttlSeconds: number): Promise<void> {
    const list = this.keys.session(key);
    const seen = `${list}:uuids`;
    // 同じ uuid の再送を除いてから足す。Redis の中で一度に行う。
    await this.script(scripts.APPEND_SESSION, list, seen, ttlSeconds, ...entries.flatMap((e) => [e.uuid ?? "", e.json]));
  }

  async loadSession(key: string): Promise<string[]> {
    return this.client.lRange(this.keys.session(key), 0, -1);
  }

  /** ファイルの中身を Redis に置く。 */
  readonly blobs: BlobStore = {
    put: async (name, bytes) => void (await this.client.set(this.keys.blob(name), Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))),
    get: async (name) => this.client.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer }).get(this.keys.blob(name)),
    delete: async (names) => void (await this.client.unlink(names.map((name) => this.keys.blob(name)))),
  };

  /** プラグインが Pod の間で共有する、期限付きの値。 */
  readonly shared: SharedState = {
    set: async (key, value, ttlSeconds) => void (await this.client.set(this.keys.shared(key), value, { EX: ttlSeconds })),
    get: (key) => this.client.get(this.keys.shared(key)),
    delete: async (key) => void (await this.client.del(this.keys.shared(key))),
    increment: async (key, ttlSeconds) => {
      const name = this.keys.shared(key);
      const [count] = await this.client.multi().incr(name).expire(name, ttlSeconds, "NX").exec();
      return Number(count);
    },
  };
}
