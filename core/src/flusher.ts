import { randomUUID } from "node:crypto";
import { getLogger } from "@logtape/logtape";
import type { RedisStore } from "./redis/store.ts";
import type { BackingStore } from "./ports.ts";
import type { StoredRecord } from "./records.ts";

const log = getLogger(["du-et-yourself", "core", "flusher"]);

export type FlusherOptions = { intervalMs: number; batchSize: number; leaseMs: number };

/**
 * Redis の記録を、後から本体へ書き出す。書き出す Pod は 1 つだけ。
 * 本体に届いたと確かめてから列（outbox）を消すので、失敗しても次の回に送り直す。
 */
export class Flusher {
  private readonly owner = randomUUID();
  private readonly store: RedisStore;
  private readonly backing: BackingStore;
  private readonly options: FlusherOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private current: Promise<unknown> = Promise.resolve();
  private stopped = true;
  private failures = 0;

  constructor(store: RedisStore, backing: BackingStore, options: Partial<FlusherOptions> = {}) {
    this.store = store;
    this.backing = backing;
    this.options = { intervalMs: 10_000, batchSize: 500, leaseMs: 120_000, ...options };
  }

  start(): void {
    this.stopped = false;
    this.schedule();
  }

  /** 残りを書き出してから終わる。 */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.current;
    await this.flush().catch((error) => log.error("終わる前に本体へ書き出せませんでした", { error }));
  }

  private schedule(): void {
    if (this.stopped) return;
    // 失敗が続く間は間隔を延ばす。最長 5 分。
    const delay = Math.min(this.options.intervalMs * 2 ** this.failures, 300_000);
    this.timer = setTimeout(() => {
      this.current = this.flush()
        .then(
          () => { this.failures = 0; },
          (error) => {
            this.failures += 1;
            log.error("本体へ書き出せませんでした。間隔を空けて送り直します", { error, failures: this.failures });
          },
        )
        .finally(() => this.schedule());
    }, delay);
  }

  /** たまっている分をすべて送る。送った件数を返す。 */
  async flush(): Promise<number> {
    const batchSize = Math.min(this.options.batchSize, this.backing.limits.maxBatch);
    const gapMs = 60_000 / this.backing.limits.maxCallsPerMinute;
    let sent = 0;
    for (;;) {
      if (!(await this.store.leadOutbox(this.owner, this.options.leaseMs))) return sent;
      const entries = await this.store.readOutbox(batchSize);
      if (entries.length === 0) return sent;
      await this.backing.append(entries.map((entry) => entry.record));
      if (!(await this.store.ackOutbox(this.owner, entries))) return sent;
      sent += entries.length;
      if (entries.length < batchSize) return sent;
      await new Promise((resolve) => setTimeout(resolve, gapMs));
    }
  }
}

/** 空の Redis に、本体から記録を読み戻す。読み戻した件数を返す。 */
export async function restoreIfEmpty(store: RedisStore, backing: BackingStore): Promise<number> {
  if (!(await store.needsRestore())) return 0;
  let count = 0;
  let batch: StoredRecord[] = [];
  const push = async () => {
    await store.restore(batch);
    count += batch.length;
    batch = [];
  };
  for await (const record of backing.load()) {
    batch.push(record);
    if (batch.length === 200) await push();
  }
  if (batch.length > 0) await push();
  await store.markRestored();
  return count;
}
