import {
  createCollection, localOnlyCollectionOptions, type Collection, type CollectionConfig, type SyncConfig,
} from "@tanstack/react-db";
import type { FileRef, ModelChoice } from "@du-et-yourself/core/records";
import type { Changes, ChannelView, Draft, MessageView, Snapshot, StepView, ThreadDetail, ThreadView } from "@du-et-yourself/core/views";
import { api, ApiError, reasonOf, type ChannelInput } from "./api.ts";
import { applyDelta } from "./draft.ts";
import { progressOf } from "./steps.ts";

/**
 * Redis の写し。
 *
 * 変化の窓口（/api/changes）から届いた順に当てるので、どの Pod につないでも、切れてつなぎ直しても、Redis と同じ状態に行き着く。
 * 画面はこの写しだけを読む。画面から書くのは、まだ Redis に届いていない指示（outgoing）だけ。
 */

type SyncPrimitives<T extends object> = Parameters<SyncConfig<T, string>["sync"]>[0];

/** 変化の窓口から書き込む表。 */
class SyncedTable<T extends object> {
  readonly collection: Collection<T, string>;
  readonly rows = new Map<string, T>();
  private readonly keyOf: (row: T) => string;
  private sync: SyncPrimitives<T> | undefined;

  constructor(id: string, keyOf: (row: T) => string, handlers: Pick<CollectionConfig<T, string>, "onUpdate"> = {}) {
    this.keyOf = keyOf;
    this.collection = createCollection<T, string>({
      id,
      getKey: keyOf,
      // 写しは 1 つの接続で全部そろえるので、見ている部品がなくなっても捨てない。
      gcTime: 0,
      sync: { rowUpdateMode: "full", sync: (primitives) => { this.sync = primitives; } },
      ...handlers,
    });
  }

  start(): void {
    this.collection.startSyncImmediate();
  }

  apply(upserts: T[], deletedKeys: string[] = []): void {
    const deleted = deletedKeys.filter((key) => this.rows.has(key));
    if (!this.sync || upserts.length + deleted.length === 0) return;
    this.sync.begin();
    for (const key of deleted) {
      this.sync.write({ type: "delete", key });
      this.rows.delete(key);
    }
    for (const row of upserts) {
      const key = this.keyOf(row);
      this.sync.write(this.rows.has(key) ? { type: "update", value: row } : { type: "insert", value: row });
      this.rows.set(key, row);
    }
    this.sync.commit();
  }

  replace(rows: T[]): void {
    if (!this.sync) return;
    this.rows.clear();
    this.sync.begin({ snapshot: true });
    for (const row of rows) {
      this.sync.write({ type: "insert", value: row });
      this.rows.set(this.keyOf(row), row);
    }
    this.sync.commit();
    this.sync.markReady();
  }
}

const threadTable = new SyncedTable<ThreadView>("threads", (thread) => thread.id, {
  // 停止だけがここを通る。Redis に記録されるまでの間、$hasPendingWrites が真になる。
  onUpdate: async ({ transaction }) => {
    const { thread } = await api.stop(transaction.mutations[0].key);
    applyThreads([thread]);
  },
});
const channelTable = new SyncedTable<ChannelView>("channels", (channel) => channel.id);
const messageTable = new SyncedTable<MessageView>("messages", (message) => message.id);
const stepTable = new SyncedTable<StepView>("steps", (step) => step.id);
const draftTable = new SyncedTable<Draft>("drafts", (draft) => draft.threadId);

export const channels = channelTable.collection;
export const threads = threadTable.collection;
export const messages = messageTable.collection;
export const steps = stepTable.collection;
export const drafts = draftTable.collection;

/** Redis に記録されたと確かめられていない指示。確かめられたら消え、messages の行だけが残る。 */
export type Outgoing = {
  id: string;
  threadId: string;
  /** 新しい会話の最初の指示なら、どこに始めるか。 */
  start: { botId: string } | { channelId: string } | null;
  text: string;
  files: FileRef[];
  choice: ModelChoice;
  createdAt: number;
  error: string | null;
  /** 返事を受け取れなかった。Redis には届いているかもしれない。 */
  unanswered: boolean;
};

export const outgoing = createCollection(
  localOnlyCollectionOptions({ id: "outgoing", getKey: (row: Outgoing) => row.id }),
);

/** 会話ごとの、過去のメッセージを取り終えたか。 */
export type Loaded = { threadId: string; state: "loading" | "ready" | "missing" | "failed"; error: string | null };

export const loaded = createCollection(
  localOnlyCollectionOptions({ id: "loaded", getKey: (row: Loaded) => row.threadId }),
);

function applyChannels(rows: ChannelView[]): void {
  channelTable.apply(rows.filter((row) => row.updatedAt >= (channelTable.rows.get(row.id)?.updatedAt ?? 0)));
}

function applyThreads(rows: ThreadView[]): void {
  threadTable.apply(rows.filter((row) => row.revision >= (threadTable.rows.get(row.id)?.revision ?? 0)));
}

/** メッセージは書き換わらないので、まだないものだけを足す。 */
function applyMessages(rows: MessageView[]): void {
  messageTable.apply(rows.filter((row) => !messageTable.rows.has(row.id)));
  dropArrived();
}

/** 取りに行った返事より先に、新しい変化が届いていることがあるので、後戻りはさせない。 */
function applySteps(rows: StepView[]): void {
  stepTable.apply(rows.filter((row) => {
    const current = stepTable.rows.get(row.id);
    return !current || progressOf(row) >= progressOf(current);
  }));
}

/** 返事は受け取れなかったが、Redis には届いていた指示を片付ける。 */
function dropArrived(): void {
  const arrived = outgoing.toArray.filter((row) => row.unanswered && messageTable.rows.has(row.id));
  if (arrived.length > 0) outgoing.delete(arrived.map((row) => row.id));
}

function applyDetail({ thread, messages, steps }: ThreadDetail): void {
  applySteps(steps);
  applyMessages(messages);
  applyThreads([thread]);
}

function applyChanges(changes: Changes): void {
  applyChannels(changes.channels);
  const next = new Map<string, Draft | undefined>();
  const draftOf = (threadId: string) => (next.has(threadId) ? next.get(threadId) : draftTable.rows.get(threadId));
  for (const delta of changes.texts) next.set(delta.threadId, applyDelta(draftOf(delta.threadId), delta));
  for (const { threadId, taskId } of changes.messages) {
    if (taskId !== undefined && draftOf(threadId)?.taskId === taskId) next.set(threadId, undefined);
  }
  for (const { id, state } of changes.threads) {
    if (state === "idle" || state === "queued") next.set(id, undefined);
  }
  applySteps(changes.steps);
  applyMessages(changes.messages);
  draftTable.apply(
    [...next.values()].filter((draft) => draft !== undefined),
    [...next].filter(([, draft]) => draft === undefined).map(([threadId]) => threadId),
  );
  applyThreads(changes.threads);
}

// 会話を開く

let viewing: string | null = null;

function setLoaded(row: Loaded): void {
  if (loaded.has(row.threadId)) loaded.update(row.threadId, (draft) => void Object.assign(draft, row));
  else loaded.insert(row);
}

/** 会話を開く。過去のメッセージをまだ持っていなければ取る。 */
export async function openThread(threadId: string, retry = false): Promise<void> {
  viewing = threadId;
  const current = loaded.get(threadId);
  if (current && current.state !== "failed" && !retry) return;
  setLoaded({ threadId, state: "loading", error: null });
  try {
    applyDetail(await api.thread(threadId));
    setLoaded({ threadId, state: "ready", error: null });
  } catch (error) {
    const missing = error instanceof ApiError && error.status === 404;
    setLoaded({ threadId, state: missing ? "missing" : "failed", error: reasonOf(error) });
  }
}

// 画面からの操作

export function send(row: Pick<Outgoing, "id" | "threadId" | "start" | "text" | "files" | "choice">): void {
  outgoing.insert({ ...row, createdAt: Date.now(), error: null, unanswered: false });
  // 新しい会話には、ほかに取るべきメッセージがない。
  if (row.start !== null) setLoaded({ threadId: row.threadId, state: "ready", error: null });
  void deliver(row.id);
}

/** 同じ ID で送り直す。前の分が届いていても、Redis は 2 回目を受け付けない。 */
export function resend(id: string): void {
  outgoing.update(id, (draft) => { Object.assign(draft, { error: null, unanswered: false }); });
  void deliver(id);
}

async function deliver(id: string): Promise<void> {
  const { threadId, start, text, choice, files: attached } = outgoing.get(id)!;
  const files = attached.map((file) => file.id);
  try {
    applyDetail(
      start === null ? await api.addMessage(threadId, { id, text, files, choice })
        : "botId" in start ? await api.createThread({ threadId, botId: start.botId, id, text, files, choice })
        : await api.startThread(start.channelId, { threadId, id, text, files, choice }),
    );
    outgoing.delete(id);
  } catch (error) {
    outgoing.update(id, (draft) => {
      Object.assign(draft, { error: reasonOf(error), unanswered: !(error instanceof ApiError) });
    });
    dropArrived();
  }
}

/** 許可を待っている道具に返事をする。Redis に記録できなければ、失敗の理由で reject する。 */
export async function decide(stepId: string, decision: "approve" | "reject"): Promise<void> {
  applyDetail(await api.decide(stepId, decision));
}

/** チャンネルを作る。Redis に記録できなければ、失敗の理由で reject する。 */
export async function createChannel(ids: { id: string; leadThreadId: string }, input: ChannelInput): Promise<void> {
  applyChannels([await api.createChannel({ ...ids, ...input })]);
}

export async function updateChannel(id: string, input: ChannelInput): Promise<void> {
  applyChannels([await api.updateChannel(id, input)]);
}

/** 停止する。Redis に記録できなければ、失敗の理由で reject する。 */
export async function stop(threadId: string): Promise<void> {
  await threads.update(threadId, (draft) => { draft.state = "stopping"; }).when("settled");
}

// 変化の窓口

/** loggedOut: ログインの期限が切れた。つなぎ直しても断られるので、ログインし直すのを待つ。 */
export type Connection = "connecting" | "open" | "lost" | "loggedOut";

let connection: Connection = "connecting";
const connectionListeners = new Set<() => void>();

export const connectionStore = {
  get: () => connection,
  subscribe(listener: () => void) {
    connectionListeners.add(listener);
    return () => void connectionListeners.delete(listener);
  },
};

function setConnection(next: Connection): void {
  connection = next;
  for (const listener of connectionListeners) listener();
}

/** Orchestrator は 15 秒ごとに合図を送る。これより長く何も届かなければ、切れたとみなす。 */
const SILENCE_MS = 40_000;

/** 写しを保つ。戻り値を呼ぶとやめる。 */
export function startReplica(): () => void {
  for (const table of [channelTable, threadTable, messageTable, stepTable, draftTable]) table.start();

  let source: EventSource | undefined;
  let position: string | null = null;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;

  const disconnect = () => {
    clearTimeout(retry);
    clearTimeout(silence);
    source?.close();
    source = undefined;
  };
  const reconnect = () => {
    disconnect();
    setConnection("lost");
    retry = setTimeout(connect, Math.min(1000 * 2 ** failures++, 15_000));
  };
  const connect = () => {
    disconnect();
    const opened = new EventSource(position === null ? "/api/changes" : `/api/changes?after=${position}`);
    source = opened;
    let work = Promise.resolve();
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(reconnect, SILENCE_MS);
    };
    const alive = () => {
      failures = 0;
      if (connection !== "open") setConnection("open");
    };
    // 届いた順に、1 つずつ当てる。
    const handle = (type: string, apply: (data: string) => void | Promise<void>) =>
      opened.addEventListener(type, (event: MessageEvent<string>) => {
        heard();
        work = work.then(async () => {
          if (source !== opened) return;
          await apply(event.data);
          if (source !== opened) return;
          position = event.lastEventId;
          alive();
        }).catch((error) => {
          console.error(error);
          if (source !== opened) return;
          // どこまで当てたか分からないので、全体から取り直す。
          position = null;
          reconnect();
        });
      });
    heard();
    handle("snapshot", (data) => applySnapshot(JSON.parse(data) as Snapshot));
    handle("changes", (data) => applyChanges(JSON.parse(data) as Changes));
    opened.addEventListener("ping", () => {
      heard();
      // 初めてつないだときは、全体が届くまで待つ。
      if (position !== null) alive();
    });
    opened.addEventListener("error", () => {
      if (source !== opened) return;
      reconnect();
      // EventSource は断られた理由を教えないので、ログインが切れたのかを別に確かめる。
      api.status().catch((error) => {
        if (!(error instanceof ApiError && error.status === 401) || connection === "open") return;
        disconnect();
        setConnection("loggedOut");
      });
    });
  };
  // 見えていないタブは接続を閉じ、見えたら続きから受け取る。
  // ブラウザは 1 つの宛先に同時に 6 本までしかつながないので、開きっぱなしのタブで埋めない。
  const onVisibility = () => {
    if (document.visibilityState === "hidden") return disconnect();
    if (!source) connect();
  };

  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("online", connect);
  onVisibility();
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("online", connect);
    disconnect();
  };
}

/** 全体で置き換える。開いている会話のメッセージは取り直し、ほかの会話は次に開いたときに取る。 */
async function applySnapshot(snapshot: Snapshot): Promise<void> {
  const reload = viewing !== null && loaded.get(viewing)?.state === "ready" ? viewing : null;
  const detail = reload === null ? null : await api.thread(reload).catch((error) => {
    // まだ送れていない新しい会話は、Redis にない。
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  });
  const others = loaded.toArray.map((row) => row.threadId).filter((id) => id !== viewing);
  if (others.length > 0) loaded.delete(others);
  channelTable.replace(snapshot.channels);
  threadTable.replace(snapshot.threads);
  messageTable.replace(detail?.messages ?? []);
  stepTable.replace([...new Map([...snapshot.waiting, ...(detail?.steps ?? [])].map((step) => [step.id, step])).values()]);
  dropArrived();
  draftTable.replace(snapshot.drafts);
  if (detail) applyThreads([detail.thread]);
}
