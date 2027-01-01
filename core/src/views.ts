import type { Message, User } from "./records.ts";

/** 画面（web/）と受け渡す形。画面はこれを Redis の写しとして持つ。 */

/** queued: 順番待ち、running: 答えている途中、stopping: 停止を受け付けた。 */
export type ThreadState = "idle" | "queued" | "running" | "stopping";

export type ThreadView = {
  id: string;
  botId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  state: ThreadState;
  /** 会話が変わるたびに増える。小さいほうが古い。 */
  revision: number;
};

export type MessageView = Message & { id: string };

/** 答えの途中経過。答え終えると、同じ taskId のメッセージに置き換わる。 */
export type Draft = { threadId: string; taskId: string; attempt: number; text: string };

/** 途中経過に足す文字。offset は、答えの中で text が始まる位置（文字数）。 */
export type TextDelta = Draft & { offset: number };

/** 変化の窓口が最初に流す、いまの全体。メッセージは会話ごとに GET /api/threads/:id で取る。 */
export type Snapshot = { threads: ThreadView[]; drafts: Draft[] };

/** 変化の窓口が続けて流す差分。texts、messages、threads の順に当てる。 */
export type Changes = { texts: TextDelta[]; messages: MessageView[]; threads: ThreadView[] };

/** 会話を開いたとき、作ったとき、指示を送ったときに返す。送ったときの messages は、受け付けた指示だけ。 */
export type ThreadDetail = { thread: ThreadView; messages: MessageView[] };

export type BotView = { id: string; name: string };

export type Status = {
  /** ログインしている人。認証を使わない設定なら null。 */
  user: User | null;
  store: string;
  /** 本体にまだ届いていない記録。 */
  backlog: { count: number; oldestAt: number | null };
  /** Redis のメモリの使用率。上限を決めていなければ null。 */
  memoryUse: number | null;
  runs: { name: string; used: number; limit: number }[];
};
