"use client";

import { useLiveQuery } from "@tanstack/react-db";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { QuotaView, Status, ThreadState } from "@du-et-yourself/core/views";
import { api, reasonOf } from "../lib/api.ts";
import { useBots } from "../lib/bots.ts";
import { leftOf, nameOfWindow } from "../lib/quota.ts";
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
  const status = useStatus();
  return (
    <div className="app" data-page={pathname === "/" ? "home" : "chat"}>
      <Sidebar pathname={pathname} status={status} />
      <main>
        {status && <QuotaStrip quotas={status.quotas} />}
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

function Sidebar({ pathname, status }: { pathname: string; status: Status | null }) {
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
                {thread.waitingUntil !== null && thread.waitingUntil > Date.now() && <strong className="asking">許可待ち</strong>}
              </span>
            </Link>
          </li>
        ))}
        {isReady && data.length === 0 && <li className="meta empty">会話はまだありません</li>}
      </ul>
      {status && <StatusPanel status={status} />}
    </nav>
  );
}

function useStatus(): Status | null {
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
  return status;
}

function StatusPanel({ status }: { status: Status }) {
  const { runs, backlog, memoryUse, store, user, quotas } = status;
  return (
    <>
      {quotas.map((view) => <QuotaPanel key={view.plugin} view={view} />)}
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

/** 枠とクレジットの残り。 */
function QuotaPanel({ view: { plugin, quota } }: { view: QuotaView }) {
  const now = Date.now();
  return (
    <section className="status quota" aria-label={`${plugin} の残り`}>
      <p className="quota-head">
        <span>{plugin} の残り</span>
        <span className="meta">{quota && `${ageOf(quota.asOf).replace("から", "")}の値`}</span>
      </p>
      {!quota && <p className="meta">まだ分かりません。次に答えたときに出ます。</p>}
      {quota?.windows.map((window) => {
        const left = leftOf(window, now);
        return (
          <div key={window.label} className="quota-row">
            <span>{nameOfWindow(window)}</span>
            <strong>{left.text}</strong>
            {left.percent !== null && <meter min={0} max={100} low={20} optimum={100} value={left.percent} aria-label={`${nameOfWindow(window)}の残り`} />}
            <span className="meta">{left.reset}</span>
          </div>
        );
      })}
      {quota && (
        <div className="quota-row">
          <span>クレジット</span>
          <span>
            {quota.credits === null ? "分かりません"
              : quota.credits.remaining ? `${quota.credits.remaining.amount.toLocaleString("ja-JP")} ${quota.credits.remaining.unit}`
              : quota.credits.note}
          </span>
        </div>
      )}
    </section>
  );
}

/** 会話の一覧が隠れる狭い画面で、残りを 1 行で出す。 */
function QuotaStrip({ quotas }: { quotas: QuotaView[] }) {
  const now = Date.now();
  const known = quotas.filter(({ quota }) => quota && quota.windows.length > 0);
  if (known.length === 0) return null;
  return (
    <p className="quota-strip">
      {known.map(({ plugin, quota }) => (
        <span key={plugin}>
          {plugin} の残り: {quota!.windows.map((window) => `${nameOfWindow(window)} ${leftOf(window, now).text}`).join("、")}
        </span>
      ))}
    </p>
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
