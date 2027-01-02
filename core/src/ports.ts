import type { ZodObject, infer as Infer } from "zod";
import type { Effort, FileKind, StoredRecord, Usage, User } from "./records.ts";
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

/** モデルの提供元が備えている道具。web は、Web の検索とページの読み取り。 */
export const TOOLS = ["web"] as const;
export type Tool = (typeof TOOLS)[number];

/** モデルに渡す、道具の説明。 */
export type ToolSpec = { name: string; description: string; input: ZodObject };

/** 道具の結果。text はモデルに渡す文章。ok が偽なら、うまくいかなかった。files は、続けてモデルに見せるもの。 */
export type ToolOutput = { ok: boolean; text: string; files?: readonly ModelFile[] };

/** モデルにそのまま見せるファイル。data は base64。id から読み直せないもの（作業環境のファイル）もある。 */
export type ModelFile = { id: string; name: string; kind: "image" | "pdf"; type: string; data: string };

/** 会話に付いたファイル。name は会話の中で重ならない。中身が消えていれば null。 */
export type AttachedFile = { name: string; size: number; read(): Promise<Uint8Array | null> };

/** 差し込み口: ファイルの中身を置く場所。上限と期限は中心が決める。 */
export type BlobStore = {
  put(name: string, bytes: Uint8Array): Promise<void>;
  get(name: string): Promise<Buffer | null>;
  /** ない名前は無視する。 */
  delete(names: string[]): Promise<void>;
};

/** run: 尋ねずに動かす。ask: 利用者の許可を待つ。 */
export type Approval = "run" | "ask";

/** 道具を 1 つ動かすときに渡すもの。 */
export type ToolContext = {
  threadId: string;
  signal: AbortSignal;
  /** この会話で、利用者が書いた指示（スレッドでは、司令役からの説明も）。モデルが作った値か、渡された値かを見分けるときに使う。 */
  instructions(): Promise<string[]>;
  /** この会話が、その相手（プラグインの中での名前）の変化を待つようにする。on が偽ならやめる。見に行くのは、プラグインの watch。 */
  watch(subject: string, title: string, on?: boolean): Promise<void>;
  /** この会話に付いたファイル。 */
  files(): Promise<AttachedFile[]>;
  /** ファイルを、この答えに付ける。付けられなければ、その理由を返す。 */
  share(name: string, bytes: Uint8Array): Promise<string | null>;
  /** 会話に付いていないファイルを、答えているモデルに見せる形にする。見せられなければ、その理由を返す。 */
  look(name: string, bytes: Uint8Array): ModelFile | string;
};

export type WatchRequest = {
  subject: string;
  /** 前に返した値。初めてならない。 */
  cursor?: string;
  /** 見張りを始めた時刻。 */
  startedAt: number;
  signal: AbortSignal;
};

/** cursor が前と同じなら、何も変わっていない。over があれば、もう変わらないので見張りをやめる。その文を会話に残す。 */
export type WatchResult = {
  cursor: string;
  /** Bot を始めるほどの変化。Bot に渡す文。 */
  wake?: string;
  /** Bot を始めずに、会話に残すだけの変化。 */
  note?: string;
  over?: string;
};

/** 道具のプラグインが持つ、1 つの道具。defineTool で作る。 */
export type PluginTool = ToolSpec & {
  /** 設定に書かれていないときの扱い。外の人に見えるものと、取り消せないものは ask にする。 */
  approval: Approval;
  /** 許可を尋ねるとき、何をするかを利用者に見せる 1 文。 */
  summary?(input: never): string;
  /** 動かしても断ることが分かっているなら、その理由を返す。許可を尋ねる前に呼ぶ。 */
  refuse?(input: never): string | null;
  /**
   * 断られたと分かっているときは ok を偽にして返す。
   * 行われたかどうか分からないときは例外を投げる。許可の要る道具では、二度目を動かさず、分からないと利用者に伝える。
   */
  run(input: never, context: ToolContext): Promise<ToolOutput>;
};

type ToolDefinition<S extends ZodObject> = {
  name: string;
  description: string;
  input: S;
  approval: Approval;
  summary?(input: Infer<S>): string;
  refuse?(input: Infer<S>): string | null;
  run(input: Infer<S>, context: ToolContext): Promise<ToolOutput>;
};

/** 道具を作る。summary、refuse、run が受け取るのは、input で確かめた値だけ。 */
export function defineTool<S extends ZodObject>(tool: ToolDefinition<S>): PluginTool {
  return tool;
}

/** 差し込み口: 道具。作業環境や外のサービスなど。どのモデルからも同じように使える。 */
export type ToolPlugin = {
  name: string;
  tools: readonly PluginTool[];
  /** 会話に付いたファイルを、道具から使える場所に置くか。 */
  placesFiles?: true;
  /** 代わりになる、モデルの提供元の道具。答えるモデルがそれを備えていて、Bot に持たせているときは、このプラグインの道具を渡さない。 */
  standsInFor?: Tool;
  /** 道具の使い方のうち、1 つの道具の説明に収まらないこと。モデルへの指示に足す。 */
  guide?: string;
  /** 会話が 1 回答え終える直前に呼ぶ。途中の状態を残すなど。利用者に伝えることがあれば、その文を返す。 */
  settle?(threadId: string): Promise<string | null>;
  /** 会話が待っている相手を見に行く。道具が context.watch を呼んだものについて、くり返し呼ばれる。見られなければ例外を投げる。 */
  watch?(request: WatchRequest): Promise<WatchResult>;
  /** Orchestrator が動いている間、裏で続けることを始める。戻り値を呼ぶとやめる。どの Pod でも動く。 */
  start?(): () => Promise<void>;
};

export type ModelRequest = {
  threadId: string;
  model: string;
  /** 対応しているモデルにだけ付く。 */
  effort?: Effort;
  systemPrompt: string;
  prompt: string;
  /** prompt と一緒に見せるファイル。reads が返した種類のものだけ。 */
  files?: readonly ModelFile[];
  /** この Bot に使わせてよい、提供元の道具。ここにないものは使わせない。 */
  tools: readonly Tool[];
  /** 中心が動かす道具。モデルが呼んだら callTool に渡し、結果をモデルに返す。 */
  functions: readonly ToolSpec[];
  /** 名前と値の確かめ、許可、記録、上限は中心が受け持つ。signal で止められたときだけ例外を投げる。 */
  callTool(name: string, input: unknown): Promise<ToolOutput>;
  /**
   * 答えている途中に届いた、利用者の言葉。なければ null。受け取ったら、利用者の発言としてモデルに渡す。files は画像だけ。
   * callTool の結果をモデルに渡す前にだけ呼ぶ。そこなら、モデルは必ずもう一度続きを書く。
   */
  incoming?(): Promise<{ text: string; files: readonly ModelFile[] } | null>;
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
  /** 続きから始める記録が、期限を過ぎて消えていた。中心が、保存済みの会話から頼み直す。 */
  | { kind: "forgotten" }
  | { kind: "limited"; resetsAt?: number }
  /** 呼ぶ相手が動いていない。reason は、どうすれば使えるかまで、人が読む文で書く。 */
  | { kind: "unavailable"; reason: string }
  | { kind: "failed"; reason: string; usage: Usage | null; costUsd: number | null };

/** いま呼べるか。呼べなければ、その理由を人が読む文で書く。 */
export type Availability = { ready: true } | { ready: false; reason: string };

/** 差し込み口: モデル。 */
export type ModelSpec = {
  /** 提供元に渡す名前。 */
  id: string;
  /** 人に見せる名前。 */
  name: string;
  /** 向き不向き。選ぶ人と AI に見せる。 */
  note?: string;
  /** 対応しているエフォートの段階。対応していなければ空。 */
  efforts: readonly Effort[];
  /** 選ばなかったときの段階。 */
  effort?: Effort;
  /** 契約の枠の外で料金がかかることがあるなど、設定に名前を書いたときだけ選べるようにする。 */
  byName?: true;
};

export type ModelPlugin = {
  name: string;
  /** この提供元が備えている道具。 */
  tools: readonly Tool[];
  /** この契約や機械で選べるモデル。なければ、設定に書いたモデルだけで、エフォートは選べない。 */
  models?: readonly ModelSpec[];
  /** 呼んでみて、この契約では使えないと分かったモデルと、その理由。 */
  refused?(): Promise<Record<string, string>>;
  /** signal で止められたときは、例外を投げるか failed を返す。 */
  run(request: ModelRequest): Promise<ModelResult>;
  /** 文字のほかに、そのまま見られるもの。なければ、何も見られない。画面が開いている間、繰り返し呼ばれる。 */
  reads?(): Promise<readonly FileKind[]>;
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

/** 利用者への知らせ。text は 1 文で、答えの中身や許可する内容は入らない。url は、画面のその会話。 */
export type Notice = { text: string; url: string };

/** 差し込み口: 知らせ。画面を開いていない人に届ける。 */
export type NotifierPlugin = {
  name: string;
  /**
   * userId はログインに使う ID（認証を使わない設定では空）。たまっていれば notices は 2 つ以上になる。1 つにまとめて送る。
   * 届け先を決めていない人なら、何もせずに偽を返す。届いたと確かめられなければ例外を投げる。後でもう一度呼ばれるので、2 度届くことはあってよい。
   */
  send(userId: string, notices: readonly Notice[]): Promise<boolean>;
};

/** プラグインを作るときに渡すもの。 */
export type PluginContext = {
  /** 環境変数を読む。なければ例外を投げる。 */
  env(name: string): string;
  sessions: SessionLog;
  shared: SharedState;
  /** モデルに見せる形のファイル。同じ ID からは、いつも同じものを返す。消えていれば null。 */
  file(id: string): Promise<ModelFile | null>;
  /** どの Pod かを問わず、その会話が動いているか、順番を待っているか。 */
  busy(threadId: string): Promise<boolean>;
};

/**
 * プラグインのパッケージが公開するもの。name は config.yaml の plugin に書く名前。
 * 中心はプラグインを知らない。どれを使えるかは orchestrator/src/plugins.ts が決める。
 */
export type ModelPluginFactory = { name: string; create(settings: Dict, context: PluginContext): ModelPlugin };

export type ToolPluginFactory = { name: string; create(settings: Dict, context: PluginContext): ToolPlugin };

export type BackingStoreFactory = { name: string; create(settings: Dict, context: PluginContext): BackingStore };

export type AuthPluginFactory = { name: string; create(settings: Dict, context: PluginContext): AuthPlugin };

export type NotifierPluginFactory = { name: string; create(settings: Dict, context: PluginContext): NotifierPlugin };
