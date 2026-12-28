import type { StoredRecord, Usage } from "./records.ts";
import type { Dict } from "./settings.ts";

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

export type ModelRequest = {
  threadId: string;
  model: string;
  systemPrompt: string;
  prompt: string;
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
  | { kind: "failed"; reason: string; usage: Usage | null; costUsd: number | null };

/** 差し込み口: モデル。 */
export type ModelPlugin = {
  name: string;
  /** signal で止められたときは、例外を投げるか failed を返す。 */
  run(request: ModelRequest): Promise<ModelResult>;
};

/** モデルのプラグインが、会話の再開に使う記録を Redis に置く場所。 */
export type SessionLog = {
  /** 同じ uuid の行は 1 回だけ足す。ttlSeconds の間使わなければ消える。 */
  appendSession(key: string, entries: { json: string; uuid?: string }[], ttlSeconds: number): Promise<void>;
  loadSession(key: string): Promise<string[]>;
};

/** プラグインを作るときに渡すもの。 */
export type PluginContext = {
  /** 環境変数を読む。なければ例外を投げる。 */
  env(name: string): string;
  timeZone: string;
  sessions: SessionLog;
};

/**
 * プラグインのパッケージが公開するもの。name は config.yaml の plugin に書く名前。
 * 中心はプラグインを知らない。どれを使えるかは orchestrator/src/plugins.ts が決める。
 */
export type ModelPluginFactory = { name: string; create(context: PluginContext): ModelPlugin };

export type BackingStoreFactory = { name: string; create(settings: Dict, context: PluginContext): BackingStore };
