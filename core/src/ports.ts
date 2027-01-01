import type { StoredRecord, Usage, User } from "./records.ts";
import type { Dict } from "./settings.ts";
import type { Quota } from "./views.ts";

/** 差し込み口: 本体（Redis の記録を後から永続化する保存先）。 */
export type BackingStore = {
  name: string;
  /** 1 回に受け取れる件数と、1 分に呼べる回数。Orchestrator はこれに合わせて送る。 */
  limits: { maxBatch: number; maxCallsPerMinute: number };
  /** 同じ ID と版の記録を 2 回渡されても、load で 1 件に見えること。失敗したら例外を投げる。 */
  append(records: StoredRecord[]): Promise<void>;
  /** すべての記録の最新の版を返す。空の Redis に読み戻すときに使う。 */
  load(): AsyncIterable<StoredRecord>;
};

/** Bot に持たせられる道具。web は、Web の検索とページの読み取り。 */
export const TOOLS = ["web"] as const;
export type Tool = (typeof TOOLS)[number];

export type ModelRequest = {
  threadId: string;
  model: string;
  systemPrompt: string;
  prompt: string;
  /** この Bot に使わせてよい道具。ここにないものは使わせない。 */
  tools: readonly Tool[];
  /** 前回の続きから始めるときの値。なければ新しく始める。 */
  resume?: { sessionId: string; costUsd: number };
  signal: AbortSignal;
  onText(text: string): void;
};

export type ModelResult =
  | {
      kind: "answer";
      text: string;
      /** 次の呼び出しで続きから始めるための値。costUsd はセッションの開始からの累計。 */
      session?: { sessionId: string; costUsd: number };
      usage: Usage | null;
      costUsd: number | null;
    }
  | { kind: "limited"; resetsAt?: number }
  /** 呼ぶ相手が動いていない。reason は、どうすれば使えるかまで、人が読む文で書く。 */
  | { kind: "unavailable"; reason: string }
  | { kind: "failed"; reason: string; usage: Usage | null; costUsd: number | null };

/** いま呼べるか。呼べなければ、その理由を人が読む文で書く。 */
export type Availability = { ready: true } | { ready: false; reason: string };

/** 差し込み口: モデル。 */
export type ModelPlugin = {
  name: string;
  /** このプラグインが使わせられる道具。 */
  tools: readonly Tool[];
  /** signal で止められたときは、例外を投げるか failed を返す。 */
  run(request: ModelRequest): Promise<ModelResult>;
  /** いま呼べるかを、モデルを動かさずに確かめる。なければ、いつでも呼べるとみなす。画面が開いている間、繰り返し呼ばれる。 */
  check?(): Promise<Availability>;
  /**
   * 契約の枠とクレジットの残り。まだ分からなければ null。枠のない提供元は、この関数を持たない。
   * 画面が 10 秒ごとに呼ぶので、提供元へは毎回問い合わせず、覚えている値を返す。
   */
  quota?(): Promise<Quota | null>;
};

/** モデルのプラグインが、会話の再開に使う記録を Redis に置く場所。 */
export type SessionLog = {
  /** 同じ uuid の行は 1 回だけ足す。ttlSeconds の間使わなければ消える。 */
  appendSession(key: string, entries: { json: string; uuid?: string }[], ttlSeconds: number): Promise<void>;
  loadSession(key: string): Promise<string[]>;
};

/** 差し込み口: 認証。画面と /api を開いた人がだれかを確かめる。 */
export type AuthPlugin = {
  name: string;
  /** ログインしている人を返す。null なら、/api も画面のファイルも返さない。 */
  authenticate(request: Request): Promise<User | null>;
  /** ログインしていない人が画面を開いたときの返事。ログインの場所へ移すなど。 */
  challenge(request: Request): Response;
  /**
   * /auth/ で始まるパスへの要求に答える。なければ null。ログインしていない人からも届く。
   * POST /auth/logout には必ず答える（画面のログアウトが呼ぶ）。
   */
  handle(request: Request): Promise<Response | null>;
};

/** すべての Pod で共有する、期限付きの小さな値。Redis だけに置き、本体には書き出さない。 */
export type SharedState = {
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  get(key: string): Promise<string | null>;
  delete(key: string): Promise<void>;
  /** 1 増やした後の数を返す。期限は、最初に増やしたときから数える。 */
  increment(key: string, ttlSeconds: number): Promise<number>;
};

/** プラグインを作るときに渡すもの。 */
export type PluginContext = {
  /** 環境変数を読む。なければ例外を投げる。 */
  env(name: string): string;
  sessions: SessionLog;
  shared: SharedState;
};

/**
 * プラグインのパッケージが公開するもの。name は config.yaml の plugin に書く名前。
 * 中心はプラグインを知らない。どれを使えるかは orchestrator/src/plugins.ts が決める。
 */
export type ModelPluginFactory = { name: string; create(settings: Dict, context: PluginContext): ModelPlugin };

export type BackingStoreFactory = { name: string; create(settings: Dict, context: PluginContext): BackingStore };

export type AuthPluginFactory = { name: string; create(settings: Dict, context: PluginContext): AuthPlugin };
