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
  /** チャンネルの会話だけに付く。lead は司令役との会話、work はそこから起きたスレッド。 */
  channelId?: string;
  role?: "lead" | "work";
  /** 終わったら、司令役を呼んで続きをさせる。 */
  callLead?: true;
  lastReport?: Report;
};

/** 同じ目的の作業を集める場所。司令役との会話が 1 つあり、作業はスレッドに分けて進める。 */
export type Channel = {
  name: string;
  /** 目的と決まり。このチャンネルのどの会話でも、モデルに伝える。 */
  topic: string;
  leadThreadId: string;
  /** 司令役と、スレッドで作業する Bot。 */
  leadBotId: string;
  workBotId: string;
  createdAt: number;
  updatedAt: number;
  createdBy?: User;
};

/** done は終わった、question は利用者に聞かないと進めない、blocked は進められない。 */
export type ReportKind = "done" | "question" | "blocked";

export type Report = { kind: ReportKind; summary: string; at: number };

export type ModelResume = { plugin: string; sessionId: string; costUsd: number };

/** モデルがどれだけ考えるか。高いほど、よく考え、時間と枠を多く使う。段階と、対応しているモデルは、プラグインが知っている。 */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/** llm は設定の models の名前。model がなければそのいつものモデル、effort がなければそのモデルの初めの段階。 */
export type ModelPick = { llm: string; model?: string; effort?: Effort };

/** image と pdf は、見られるモデルがある。text は、どのモデルでも道具で読める。other は、作業環境の道具でだけ開ける。 */
export type FileKind = "image" | "pdf" | "text" | "other";

/** 発言に付けたファイル。中身が残っているかは、読みに行くまで分からない。 */
export type FileRef = { id: string; name: string; kind: FileKind; size: number };

/** ファイルについての記録。中身はここには入れない（files.ts）。 */
export type StoredFile = {
  name: string;
  kind: FileKind;
  /** 画面に返すときの種類。 */
  type: string;
  /** 縮めた画像を別に置いていれば、その種類。 */
  view?: string;
  size: number;
  /** 縮めた画像も合わせて、置いている大きさ。消したら 0。 */
  stored: number;
  /** 送った人の ID。会話に付くまでは、この人だけが見られる。 */
  owner: string;
  /** new は、まだ会話に付いていない。kept は付いた。gone は消した。 */
  state: "new" | "kept" | "gone";
  createdAt: number;
  /** 消す時刻。消し終えたら null。 */
  nextAt: number | null;
};

/** どのモデルに答えさせるか。人か司令役が指すか、予定に書いてあるか、AI に選ばせる。 */
export type ModelChoice = ({ by: "person" | "lead" | "schedule" } & ModelPick) | { by: "ai" };

/** 答えたモデルと、それを選んだのがだれか。default は、だれも選んでいない会話で、Bot のいつものモデルが答えたとき。 */
export type AnsweredBy = { llm: string; model: string; effort?: Effort; chosenBy: "person" | "lead" | "schedule" | "ai" | "default"; reason?: string };

export type Message = {
  threadId: string;
  /** decision は、道具を動かす許可への、利用者の返事。lead は、司令役からスレッドへの説明。report は、スレッドからチャンネルへの報告。event は、予定の時刻が来たことと、見張っている相手の変化。 */
  role: "user" | "bot" | "notice" | "decision" | "lead" | "report" | "event";
  text: string;
  /** 指示を書いた人。認証を使わない設定で書いた指示と、Bot の答えにはない。 */
  author?: User;
  createdAt: number;
  taskId?: string;
  /** 指示に付く。なければ、その会話で前に選んだもの、それもなければ Bot のいつものモデルが答える。 */
  choice?: ModelChoice;
  /** decision に付く。どの道具への返事か。 */
  stepId?: string;
  /** report に付く。どのスレッドの報告か。 */
  report?: { threadId: string; title: string; kind: ReportKind };
  /** event に付く。どの予定か、何を見張っていたか。 */
  event?: { kind: "schedule" | "watch"; id: string; title: string };
  /** 司令役か予定が渡した、利用者の発言の写しに付く。元のメッセージの ID。 */
  copiedFrom?: string;
  /** Bot の答えに付く。 */
  answeredBy?: AnsweredBy;
  files?: FileRef[];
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
  model?: string;
  effort?: Effort;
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

/** 会話をまたいで覚えておくこと。rule は利用者が言った決まり、note は分かったことや決まったこと。 */
export type Memory = {
  /** person は、その人のどの会話でも。channel は、そのチャンネルだけ。 */
  scope: "person" | "channel";
  /** 人の ID（認証を使わない設定では空）か、チャンネルの ID。 */
  owner: string;
  kind: "rule" | "note";
  text: string;
  /** 使う場面か話題。rule になければ、いつも守る。 */
  topic?: string;
  /** rule の根拠になった、利用者の発言。画面で書いたものにはない。 */
  quote?: string;
  /** 覚えた会話と Bot。画面で書いたものにはない。 */
  threadId?: string;
  botId?: string;
  /** 読んでよい Bot の区画。なければ、どの Bot も読める。 */
  area?: string;
  createdAt: number;
  updatedAt: number;
  /** 忘れた。text は空になる。 */
  forgottenAt?: number;
};

export type Day = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

/** 予定の時刻。計算は when.ts。 */
export type When =
  /** at は「2027-01-05T09:00」。 */
  | { repeat: "once"; at: string }
  | { repeat: "weekly"; days: Day[]; time: string }
  /** その日のない月は、月の終わりの日。 */
  | { repeat: "monthly"; day: number; time: string }
  /** from から数えて、minutes 分ごと。 */
  | { repeat: "interval"; minutes: number; from: number };

/** 決めた時刻に、Bot を始めること。1 回だけなら同じ会話で、くり返しなら、回ごとに新しい会話で始める。 */
export type Schedule = {
  title: string;
  /** 始めるときに、Bot に頼むこと。 */
  prompt: string;
  when: When;
  /** 頼んだ人の ID（認証を使わない設定では空）。 */
  owner: string;
  /** 頼んだ会話と、そのときの利用者の発言。 */
  threadId: string;
  messageId: string;
  /** 始める Bot と、答えるモデル。モデルがなければ、選ばずに送った指示と同じ。 */
  botId: string;
  pick?: ModelPick;
  /** off は、利用者が止めている。ended は、終わったか、消した。 */
  state: "on" | "off" | "ended";
  /** 次に始める時刻。on でなければ null。 */
  nextAt: number | null;
  /** 前に始めた時刻と、その会話。 */
  lastAt?: number;
  lastThreadId?: string;
  createdAt: number;
  updatedAt: number;
};

/** 会話が、外のもの（PR など）の変化を待っていること。変わったら、その会話の Bot を始める。 */
export type Watch = {
  threadId: string;
  owner: string;
  /** どの道具のものか（config.yaml の tools の名前）と、その中での名前。 */
  toolset: string;
  subject: string;
  title: string;
  state: "on" | "ended";
  /** 道具のプラグインが、前に見たところを覚えておく値。 */
  cursor?: string;
  /** Bot を始めた回数。 */
  wakes: number;
  nextAt: number | null;
  startedAt: number;
  /** 最後に変化があった時刻。 */
  changedAt: number;
};

export type LlmCall = {
  threadId: string;
  taskId: string;
  /** choice は、どのモデルに答えさせるかを AI が決めた呼び出し。 */
  purpose: "conversation" | "choice";
  plugin: string;
  model: string;
  effort?: Effort;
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
  channels: Channel;
  threads: Thread;
  messages: Message;
  tasks: Task;
  llm_calls: LlmCall;
  task_steps: TaskStep;
  approvals: ApprovalRequest;
  memories: Memory;
  schedules: Schedule;
  watches: Watch;
  files: StoredFile;
};

export type TableName = keyof Tables;

export const TABLE_NAMES: readonly TableName[] = ["channels", "threads", "messages", "tasks", "llm_calls", "task_steps", "approvals", "memories", "schedules", "watches", "files"];

/**
 * 書き込む記録。版の番号は Redis が付ける。
 * メッセージに deliver を付けると、その会話にも届ける。inbox は、次の指示として答えさせる。notes は、次に答える回に添える。
 */
export type NewRecord = {
  [T in TableName]: { table: T; id: string; data: Tables[T]; deliver?: T extends "messages" ? "inbox" | "notes" : never };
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
