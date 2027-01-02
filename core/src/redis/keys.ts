/** Redis のキー。接頭辞を変えると、同じ Redis の中で独立した環境になる（テストで使う）。 */
export function keysFor(prefix: string) {
  return {
    prefix,
    record: (table: string, id: string) => `${prefix}rec:${table}:${id}`,
    threads: `${prefix}threads`,
    threadMessages: (threadId: string) => `${prefix}thread:${threadId}:messages`,
    threadSteps: (threadId: string) => `${prefix}thread:${threadId}:steps`,
    /** 道具の結果の全文。期限を付けて置く。 */
    stepOutput: (stepId: string) => `${prefix}step:${stepId}:output`,
    /** 本体にまだ届いていない記録。 */
    outbox: `${prefix}outbox`,
    outboxLease: `${prefix}outbox:lease`,
    /** 実行を待つ会話。 */
    ready: `${prefix}ready`,
    /** 実行中の会話と、引き取ってよくなる時刻。 */
    leases: `${prefix}leases`,
    /** 会話ごとの状態: fence（取った回数）、running（実行中のタスク）、stop、revision（変わった回数）、
     *  waiting と waitingUntil（許可を待っている道具と、その期限）。 */
    lane: (threadId: string) => `${prefix}lane:${threadId}`,
    inbox: (threadId: string) => `${prefix}inbox:${threadId}`,
    runs: (day: string, model: string) => `${prefix}runs:${day}:${model}`,
    /** 答えの途中経過。答え終えたら消す。 */
    draft: (threadId: string) => `${prefix}draft:${threadId}`,
    /** 画面へ流す変化の列。列の ID が通し番号になる。 */
    changes: `${prefix}changes`,
    session: (sessionId: string) => `${prefix}session:${sessionId}`,
    shared: (key: string) => `${prefix}shared:${key}`,
    durability: `${prefix}durability`,
    restored: `${prefix}restored`,
    wakeChannel: `${prefix}wake`,
    stopChannel: `${prefix}stop`,
    changesChannel: `${prefix}changes`,
  };
}

export type Keys = ReturnType<typeof keysFor>;
