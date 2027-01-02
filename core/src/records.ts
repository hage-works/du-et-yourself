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
  /** decision は、道具を動かす許可への、利用者の返事。 */
  role: "user" | "bot" | "notice" | "decision";
  text: string;
  /** 指示を書いた人。認証を使わない設定で書いた指示と、Bot の答えにはない。 */
  author?: User;
  createdAt: number;
  taskId?: string;
  /** 指示に付く。なければ、Bot の llm が答える。 */
  choice?: ModelChoice;
  /** decision に付く。どの道具への返事か。 */
  stepId?: string;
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

/**
 * waiting: 許可を待っている。rejected: 利用者が断った。withdrawn: 許可の前に取り下げた。
 * unknown: 途中で落ちたか返事が届かず、行われたか分からない。
 */
export type StepState = "running" | "waiting" | "done" | "failed" | "rejected" | "withdrawn" | "stopped" | "unknown";

/** 道具を 1 回使ったこと。長い結果の全文は、期限を付けて Redis だけに置く。 */
export type TaskStep = {
  threadId: string;
  taskId: string;
  tool: string;
  /** モデルが渡した値（JSON）の初め。 */
  input: string;
  /** 結果の初めと終わり。 */
  output?: string;
  state: StepState;
  startedAt: number;
  finishedAt?: number;
};

/** 利用者に尋ねた許可。ID は、同じ道具の TaskStep と同じ。許可されたら、ここに残した input をそのまま動かす。 */
export type ApprovalRequest = {
  threadId: string;
  tool: string;
  /** 許可の後に続きを答えるモデル。 */
  llm: string;
  summary: string;
  /** モデルが渡した値（JSON）の全文。 */
  input: string;
  state: "waiting" | "approved" | "rejected" | "withdrawn";
  requestedAt: number;
  /** これを過ぎたら許可できない。 */
  expiresAt: number;
  decidedAt?: number;
  /** 認証を使わない設定ではない。 */
  decidedBy?: User;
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
  task_steps: TaskStep;
  approvals: ApprovalRequest;
};

export type TableName = keyof Tables;

export const TABLE_NAMES: readonly TableName[] = ["threads", "messages", "tasks", "llm_calls", "task_steps", "approvals"];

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
