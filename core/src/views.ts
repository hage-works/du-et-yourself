import type { Availability, Tool } from "./ports.ts";
import type { ApprovalRequest, Channel, FileKind, Effort, Memory, Message, Report, Schedule, TaskStep, User, Watch } from "./records.ts";

/** 画面（web/）と受け渡す形。画面はこれを Redis の写しとして持つ。 */

/** queued: 順番待ち、running: 答えている途中、stopping: 停止を受け付けた。 */
export type ThreadState = "idle" | "queued" | "running" | "stopping";

export type ThreadView = {
  id: string;
  botId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** チャンネルの会話だけに付く。 */
  channelId?: string;
  role?: "lead" | "work";
  lastReport?: Report;
  state: ThreadState;
  /** 許可を待っている道具があれば、その期限。 */
  waitingUntil: number | null;
  /** 会話が変わるたびに増える。小さいほうが古い。 */
  revision: number;
};

export type ChannelView = Channel & { id: string };

export type MessageView = Message & { id: string };

export type MemoryView = Memory & { id: string };

/** whenText は、いつ始めるかを日本語にしたもの。 */
export type ScheduleView = Schedule & { id: string; whenText: string };

export type WatchView = Watch & { id: string };

/** 道具を 1 回使ったこと。許可の要る道具なら、尋ねた許可も付く。 */
export type StepView = TaskStep & { id: string; approval?: ApprovalRequest };

/** 答えの途中経過。答え終えると、同じ taskId のメッセージに置き換わる。 */
export type Draft = { threadId: string; taskId: string; attempt: number; text: string };

/** 途中経過に足す文字。offset は、答えの中で text が始まる位置（文字数）。 */
export type TextDelta = Draft & { offset: number };

/**
 * 変化の窓口が最初に流す、いまの全体。メッセージと使った道具は、会話ごとに GET /api/threads/:id で取る。
 * 許可を待っている道具だけは、会話を開かなくても返事ができるように、waiting に入れる。
 */
export type Snapshot = { channels: ChannelView[]; threads: ThreadView[]; waiting: StepView[]; drafts: Draft[] };

/** 変化の窓口が続けて流す差分。channels、texts、messages、steps、threads の順に当てる。 */
export type Changes = { channels: ChannelView[]; texts: TextDelta[]; messages: MessageView[]; steps: StepView[]; threads: ThreadView[] };

/** 会話を開いたとき、作ったとき、指示や許可を送ったときに返す。送ったときの messages と steps は、送ったことで変わったものだけ。 */
export type ThreadDetail = { thread: ThreadView; messages: MessageView[]; steps: StepView[] };

/** llm は、選ばずに送ったときに答えるモデル。usualFor は、チャンネルを作るとき、初めに選ばれている役割。placesFiles は、付いたファイルを作業環境に置いて、道具で開けるか。 */
/** llm、model、effort は、いつものモデル。 */
export type BotView = { id: string; name: string; llm: string; model: string; effort: Effort | null; usualFor: ("lead" | "work")[]; placesFiles: boolean };

/** モデルを選ぶための材料。人には画面で見せ、AI には文章にして渡す。 */
export type ModelView = {
  /** config.yaml の models の名前。 */
  name: string;
  /** 選べるモデル。先頭が、選ばなかったときのモデル。 */
  options: {
    model: string;
    name: string;
    note: string | null;
    efforts: readonly Effort[];
    /** 選ばなかったときの段階。 */
    effort: Effort | null;
    /** この契約では使えないと分かっているときの理由。 */
    refused: string | null;
  }[];
  description: string | null;
  tools: readonly Tool[];
  /** 文字のほかに、そのまま見られるもの。 */
  reads: readonly FileKind[];
  /** 今日呼んだ回数と、その上限。 */
  used: number;
  limit: number;
  availability: Availability;
  /** 契約の枠の残り。枠のないモデルと、まだ分からないときは null。 */
  quota: Quota | null;
};

/** ファイルを付けるときの上限。 */
export type FileLimitsView = { maxFileBytes: number; maxFiles: number; keepDays: number };

export type Status = {
  /** ログインしている人。認証を使わない設定なら null。 */
  user: User | null;
  store: string;
  /** 本体にまだ届いていない記録。 */
  backlog: { count: number; oldestAt: number | null };
  /** Redis のメモリの使用率。上限を決めていなければ null。 */
  memoryUse: number | null;
  runs: { name: string; used: number; limit: number }[];
  quotas: QuotaView[];
  /** 知らせが届いていない道と、そのわけ。 */
  noticeProblems: { plugin: string; reason: string }[];
};

/**
 * 契約の枠とクレジットの残り。人と AI がモデルを選ぶときの材料で、これを見て自動で切り替えることはしない。
 * 提供元が教えない値は、推測せずに null にする。
 */
export type Quota = {
  /** 枠の数と呼び名は提供元ごとに違うので、プラグインが決める。例: 5 時間、週。 */
  windows: QuotaWindow[];
  /** null は、分からない。 */
  credits: Credits | null;
  /** この値を提供元から受け取った時刻。ほかのアプリで使った分は、次に受け取るまで入らない。 */
  asOf: number;
};

export type QuotaWindow = {
  label: string;
  /** 使った割合（0〜100）。 */
  usedPercent: number | null;
  /** 枠が戻る時刻。過ぎていたら、usedPercent は古い。 */
  resetsAt: number | null;
};

export type Credits = {
  /** 残高。金額や数を取れないときは null。 */
  remaining: { amount: number; unit: string } | null;
  /** 画面に出す説明。例: 使えます、残っていません。 */
  note: string;
};

/** 同じプラグインのモデルは同じ契約を使うので、プラグインごとに 1 つ。models は config.yaml の名前。 */
export type QuotaView = { plugin: string; models: string[]; quota: Quota | null };
