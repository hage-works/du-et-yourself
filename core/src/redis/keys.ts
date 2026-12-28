/** Redis のキー。接頭辞を変えると、同じ Redis の中で独立した環境になる（テストで使う）。 */
export function keysFor(prefix: string) {
  return {
    prefix,
    record: (table: string, id: string) => `${prefix}rec:${table}:${id}`,
    threads: `${prefix}threads`,
    threadMessages: (threadId: string) => `${prefix}thread:${threadId}:messages`,
    /** 本体にまだ届いていない記録。 */
    outbox: `${prefix}outbox`,
    outboxLease: `${prefix}outbox:lease`,
    /** 実行を待つ会話。 */
    ready: `${prefix}ready`,
    /** 実行中の会話と、引き取ってよくなる時刻。 */
    leases: `${prefix}leases`,
    /** 会話ごとの状態: fence（取った回数）、running（実行中のタスク）、stop。 */
    lane: (threadId: string) => `${prefix}lane:${threadId}`,
    inbox: (threadId: string) => `${prefix}inbox:${threadId}`,
    runs: (day: string, model: string) => `${prefix}runs:${day}:${model}`,
    events: (threadId: string) => `${prefix}events:${threadId}`,
    session: (sessionId: string) => `${prefix}session:${sessionId}`,
    durability: `${prefix}durability`,
    restored: `${prefix}restored`,
    wakeChannel: `${prefix}wake`,
    stopChannel: `${prefix}stop`,
    eventsChannel: `${prefix}events`,
  };
}

export type Keys = ReturnType<typeof keysFor>;
