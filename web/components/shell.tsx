"use client";

import { useLiveQuery } from "@tanstack/react-db";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Status, ThreadState } from "@du-et-yourself/core/views";
import { api, reasonOf } from "../lib/api.ts";
import { useBots } from "../lib/bots.ts";
import { connectionStore, startReplica, threads } from "../lib/replica.ts";

const subscribeNothing = () => () => {};

/**
 * 書き出した HTML には、会話の ID も Redis の中身もない。
 * 最初の描画は HTML と同じ仮の表示にそろえ、ブラウザで動き始めてから中身を出す。
 */
export function Shell({ children }: { children: ReactNode }) {
  const inBrowser = useSyncExternalStore(subscribeNothing, () => true, () => false);
  if (!inBrowser) return <p className="loading">読み込んでいます</p>;
  return <App>{children}</App>;
}

function App({ children }: { children: ReactNode }) {
  const connection = useSyncExternalStore(connectionStore.subscribe, connectionStore.get, connectionStore.get);
  const pathname = usePathname();
  useEffect(() => startReplica(), []);
  return (
    <div className="app" data-page={pathname === "/" ? "home" : "chat"}>
      <Sidebar pathname={pathname} />
      <main>
        {connection === "lost" && (
          <p className="banner" role="status">Orchestrator とつながっていません。つなぎ直しています。</p>
        )}
        {connection === "loggedOut" && (
          <p className="banner" role="status">
            ログインの期限が切れました。<button type="button" onClick={() => location.reload()}>ログインし直す</button>
          </p>
        )}
        {children}
      </main>
    </div>
  );
}

export const STATE_LABELS: Record<Exclude<ThreadState, "idle">, string> = {
  queued: "順番待ち",
  running: "答えています",
  stopping: "停止しています",
};

function Sidebar({ pathname }: { pathname: string }) {
  const { data, isReady } = useLiveQuery({
    query: (q) => q.from({ thread: threads }).orderBy(({ thread }) => thread.updatedAt, "desc"),
  });
  const { nameOf } = useBots();
  return (
    <nav className="sidebar" aria-label="会話">
      <div className="sidebar-head">
        <span className="brand">Du et Yourself</span>
        <Link href="/" className="button" aria-current={pathname === "/" ? "page" : undefined}>新しい会話</Link>
      </div>
      <ul className="threads">
        {data.map((thread) => (
          <li key={thread.id}>
            <Link
              href={`/chat/${thread.id}`}
              prefetch={false}
              aria-current={pathname === `/chat/${thread.id}` ? "page" : undefined}
            >
              <span className="thread-title">{thread.title}</span>
              <span className="meta">
                {nameOf(thread.botId)}
                {thread.state !== "idle" && <strong>{STATE_LABELS[thread.state]}</strong>}
              </span>
            </Link>
          </li>
        ))}
        {isReady && data.length === 0 && <li className="meta empty">会話はまだありません</li>}
      </ul>
      <StatusPanel />
    </nav>
  );
}

function StatusPanel() {
  const [status, setStatus] = useState<Status | null>(null);
  useEffect(() => {
    const update = () => {
      if (document.visibilityState === "hidden") return;
      // 取れない間は、つながっていないことを画面の上に出している。
      api.status().then(setStatus, () => setStatus(null));
    };
    update();
    const timer = setInterval(update, 10_000);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  if (!status) return null;
  const { runs, backlog, memoryUse, store, user } = status;
  return (
    <>
      <dl className="status">
        {runs.map(({ name, used, limit }) => (
          <div key={name}>
            <dt>今日の実行（{name}）</dt>
            <dd>{used} / {limit} 回</dd>
          </div>
        ))}
        {store !== "none" && (
          <div>
            <dt>本体へ未反映</dt>
            <dd>{backlog.count} 件{backlog.oldestAt !== null && `（${ageOf(backlog.oldestAt)}）`}</dd>
          </div>
        )}
        {memoryUse !== null && (
          <div>
            <dt>Redis のメモリ</dt>
            <dd>{Math.round(memoryUse * 100)}%</dd>
          </div>
        )}
      </dl>
      {user && <Account name={user.name} />}
    </>
  );
}

function Account({ name }: { name: string }) {
  const [error, setError] = useState<string | null>(null);
  const onClick = () => {
    api.logOut().then(() => location.assign("/"), (reason) => setError(`ログアウトできませんでした。${reasonOf(reason)}`));
  };
  return (
    <div className="account">
      <span>{name}</span>
      <button type="button" onClick={onClick}>ログアウト</button>
      {error && <span className="error">{error}</span>}
    </div>
  );
}

function ageOf(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  return seconds < 60 ? `${seconds} 秒前から` : `${Math.round(seconds / 60)} 分前から`;
}
