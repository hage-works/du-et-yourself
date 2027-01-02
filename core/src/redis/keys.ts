/** Redis のキー。接頭辞を変えると、同じ Redis の中で独立した環境になる（テストで使う）。 */
export function keysFor(prefix: string) {
  return {
    prefix,
    record: (table: string, id: string) => `${prefix}rec:${table}:${id}`,
    channels: `${prefix}channels`,
    threads: `${prefix}threads`,
    channelThreads: (channelId: string) => `${prefix}channel:${channelId}:threads`,
    threadMessages: (threadId: string) => `${prefix}thread:${threadId}:messages`,
    threadSteps: (threadId: string) => `${prefix}thread:${threadId}:steps`,
    memories: (scope: string, owner: string) => `${prefix}memories:${scope}:${owner}`,
    schedules: (owner: string) => `${prefix}schedules:${owner}`,
    /** 消えていないファイル。 */
    files: `${prefix}files`,
    blob: (name: string) => `${prefix}blob:${name}`,
    watches: (owner: string) => `${prefix}watches:${owner}`,
    /** 次に始める時刻の順に並べた予定か見張りと、消す時刻の順に並べたファイル。 */
    due: (table: string) => `${prefix}due:${table}`,
    /** 知らせる道ごとの、知らせるかもしれない記録（表:ID）。送る時刻の順に並ぶ。 */
    notices: (route: string) => `${prefix}notices:${route}`,
    /** 道具の結果の全文。期限を付けて置く。 */
    stepOutput: (stepId: string) => `${prefix}step:${stepId}:output`,
    /** 本体にまだ届いていない記録。 */
    outbox: `${prefix}outbox`,
    outboxLease: `${prefix}outbox:lease`,
    /** 実行を待つ会話。チャンネルのスレッドは ready:work に分け、利用者に答える会話を待たせない。 */
    ready: `${prefix}ready`,
    readyWork: `${prefix}ready:work`,
    /** 実行中の会話と、引き取ってよくなる時刻。 */
    leases: `${prefix}leases`,
    /** 会話ごとの状態: fence（取った回数）、running（実行中のタスク）、stop、revision（変わった回数）、
     *  waiting と waitingUntil（許可を待っている道具と、その期限）、queue（work なら ready:work に並ぶ）。 */
    lane: (threadId: string) => `${prefix}lane:${threadId}`,
    inbox: (threadId: string) => `${prefix}inbox:${threadId}`,
    /** 次に答える回に添えるメッセージ。 */
    notes: (threadId: string) => `${prefix}notes:${threadId}`,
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
