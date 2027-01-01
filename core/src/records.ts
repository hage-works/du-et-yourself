/** Redis と本体に残す記録の型。記録は書き換えず、同じ ID に新しい版を足す。 */

/** 画面を使う人。name は表示に使う名前で、記録にはそのときの名前を残す。 */
export type User = { id: string; name: string };

export type Thread = {
  botId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** 会話を作った人。認証を使わない設定で作った会話にはない。 */
  createdBy?: User;
  /** モデルのプラグインが会話を再開するための値。空なら、保存済みのメッセージから作り直す。 */
  resume?: ModelResume;
};

export type ModelResume = { plugin: string; sessionId: string; costUsd: number };

/** どのモデルに答えさせるか。人が指すか、AI に選ばせる。 */
export type ModelChoice = { by: "person"; llm: string } | { by: "ai" };

/** 答えたモデルと、それを選んだのがだれか。default は、選ばずに送られた指示を Bot の llm で答えたとき。 */
export type AnsweredBy = { llm: string; model: string; chosenBy: "person" | "ai" | "default"; reason?: string };

export type Message = {
  threadId: string;
  role: "user" | "bot" | "notice";
  text: string;
  /** 指示を書いた人。認証を使わない設定で書いた指示と、Bot の答えにはない。 */
  author?: User;
  createdAt: number;
  taskId?: string;
  /** 指示に付く。なければ、Bot の llm が答える。 */
  choice?: ModelChoice;
  /** Bot の答えに付く。 */
  answeredBy?: AnsweredBy;
};

export type TaskState = "running" | "done" | "failed" | "stopped" | "limited" | "undecided";

export type Task = {
  threadId: string;
  botId: string;
  /** この 1 回でまとめて渡す指示。 */
  messageIds: string[];
  state: TaskState;
  attempt: number;
  startedAt: number;
  finishedAt?: number;
  reason?: string;
};

export type LlmCall = {
  threadId: string;
  taskId: string;
  /** choice は、どのモデルに答えさせるかを AI が決めた呼び出し。 */
  purpose: "conversation" | "choice";
  plugin: string;
  model: string;
  /** モデルが使用量を返さなかったときは null。0 と区別する。 */
  usage: Usage | null;
  /** API の価格に換算した推定額。Claude Pro では請求額ではない。 */
  estimatedCostUsd: number | null;
  durationMs: number;
  at: number;
};

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type Tables = {
  threads: Thread;
  messages: Message;
  tasks: Task;
  llm_calls: LlmCall;
};

export type TableName = keyof Tables;

export const TABLE_NAMES: readonly TableName[] = ["threads", "messages", "tasks", "llm_calls"];

/** 書き込む記録。版の番号は Redis が付ける。 */
export type NewRecord = {
  [T in TableName]: { table: T; id: string; data: Tables[T] };
}[TableName];

/** 版の付いた記録。本体のプラグインはこれを受け取る。 */
export type StoredRecord = {
  table: TableName;
  id: string;
  version: number;
  at: number;
  /** data を JSON にした文字列。 */
  json: string;
};
