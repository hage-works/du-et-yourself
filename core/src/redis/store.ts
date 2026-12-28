import { getLogger } from "@logtape/logtape";
import { createClient } from "redis";
import type { NewRecord, StoredRecord, TableName, Tables } from "../records.ts";
import { keysFor, type Keys } from "./keys.ts";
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
  messageIds: string[];
};

/** 別の Pod がこの会話を引き取ったので、書き込みを拒否された。 */
export class LostLeaseError extends Error {}

/** 記録を Redis のディスクへ書き終えたことを確かめられなかった。 */
export class NotDurableError extends Error {}

export type OutboxEntry = { entryId: string; record: StoredRecord };

export type LiveEvent =
  | { type: "text"; taskId: string; text: string }
  | { type: "changed" };

type IndexEntry = { key: string; score: number };

function indexOf(record: NewRecord): IndexEntry[] {
  switch (record.table) {
    case "threads":
      return [{ key: "threads", score: record.data.updatedAt }];
    case "messages":
      return [{ key: `thread:${record.data.threadId}:messages`, score: record.data.createdAt }];
    case "tasks":
    case "llm_calls":
      return [];
  }
}

function encode(records: NewRecord[]): string {
  return JSON.stringify(
    records.map((record) => ({
      table: record.table,
      id: record.id,
      json: JSON.stringify(record.data),
      index: indexOf(record),
    })),
  );
}

export class RedisStore {
  readonly keys: Keys;
  private readonly client: RedisClient;
  private readonly durability: RedisClient;
  private readonly subscriber: RedisClient;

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

  private async getMany<T extends TableName>(table: T, ids: string[]): Promise<{ id: string; data: Tables[T] }[]> {
    const rows = await Promise.all(ids.map(async (id) => ({ id, data: await this.get(table, id) })));
    return rows.filter((row): row is { id: string; data: Tables[T] } => row.data !== null);
  }

  async listThreads(limit = 100) {
    return this.getMany("threads", await this.client.zRange(this.keys.threads, 0, limit - 1, { REV: true }));
  }

  async listMessages(threadId: string) {
    return this.getMany("messages", await this.client.zRange(this.keys.threadMessages(threadId), 0, -1));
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

  /** 指示を記録し、会話を列に並べる。同じ ID の指示なら false を返し、何もしない。 */
  async submit(threadId: string, messageId: string, records: NewRecord[]): Promise<boolean> {
    return (await this.script(scripts.SUBMIT, this.keys.prefix, threadId, messageId, encode(records))) === 1;
  }

  async claim(newTaskId: string, leaseMs: number): Promise<Claim | null> {
    for (;;) {
      const reply = (await this.script(scripts.CLAIM, this.keys.prefix, leaseMs, newTaskId)) as (string | number)[] | null;
      if (!reply) return null;
      const [threadId, fence, taskId, attempt, stop, ...messageIds] = reply.map(String);
      // 取る直前に「停止」で空になった会話。次を取る。
      if (!threadId || !fence || !taskId) continue;
      return { threadId, fence, taskId, attempt: Number(attempt), stopped: stop === "1", messageIds };
    }
  }

  private async fenced(source: string, claim: Claim, arg: string | number): Promise<string> {
    const reply = await this.script(source, this.keys.prefix, claim.threadId, claim.fence, arg);
    if (reply === "lost") throw new LostLeaseError("別の Pod がこの会話を引き取りました");
    return String(reply);
  }

  /** 引き取られないように期限を延ばす。「停止」が押されていれば "stop"。 */
  async renew(claim: Claim, leaseMs: number): Promise<"ok" | "stop"> {
    return (await this.fenced(scripts.RENEW, claim, leaseMs)) === "stop" ? "stop" : "ok";
  }

  async writeAs(claim: Claim, records: NewRecord[]): Promise<void> {
    await this.fenced(scripts.WRITE_FENCED, claim, encode(records));
  }

  async finish(claim: Claim, records: NewRecord[]): Promise<void> {
    await this.fenced(scripts.FINISH, claim, encode(records));
  }

  /** 止めるものがあれば true。 */
  async stop(threadId: string): Promise<boolean> {
    return (await this.script(scripts.STOP, this.keys.prefix, threadId)) === 1;
  }

  async isActive(threadId: string): Promise<boolean> {
    const [lease, waiting] = await Promise.all([
      this.client.zScore(this.keys.leases, threadId),
      this.client.lLen(this.keys.inbox(threadId)),
    ]);
    return lease !== null || waiting > 0;
  }

  // 回数の上限

  async reserveRun(day: string, model: string, limit: number): Promise<boolean> {
    return (await this.script(scripts.RESERVE_RUN, this.keys.runs(day, model), limit)) === 1;
  }

  async runsOn(day: string, model: string): Promise<number> {
    return Number((await this.client.get(this.keys.runs(day, model))) ?? 0);
  }

  // 画面へ流す途中経過

  async publishEvent(threadId: string, event: LiveEvent): Promise<void> {
    const key = this.keys.events(threadId);
    await this.client
      .multi()
      .xAdd(key, "*", { event: JSON.stringify(event) }, { TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: 2000 } })
      .expire(key, 86_400)
      .publish(this.keys.eventsChannel, threadId)
      .exec();
  }

  async eventsAfter(threadId: string, lastId: string): Promise<{ id: string; event: LiveEvent }[]> {
    const entries = await this.client.xRange(this.keys.events(threadId), `(${lastId}`, "+");
    return (entries ?? []).map((entry) => ({ id: entry.id, event: JSON.parse(entry.message.event ?? "null") as LiveEvent }));
  }

  async lastEventId(threadId: string): Promise<string> {
    const last = await this.client.xRevRange(this.keys.events(threadId), "+", "-", { COUNT: 1 });
    return last?.[0]?.id ?? "0-0";
  }

  async subscribe(channel: "wake" | "stop" | "events", listener: (payload: string) => void): Promise<() => Promise<void>> {
    const name = this.keys[`${channel}Channel`];
    await this.subscriber.subscribe(name, listener);
    return () => this.subscriber.unsubscribe(name, listener);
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
      return { ...record, index: indexOf(parsed) };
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
}
