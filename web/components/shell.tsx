"use client";

import { useLiveQuery } from "@tanstack/react-db";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { QuotaView, Status } from "@du-et-yourself/core/views";
import { api, reasonOf } from "../lib/api.ts";
import { useBots } from "../lib/bots.ts";
import { NEED_LABELS, needOf } from "../lib/channels.ts";
import { leftOf, nameOfWindow } from "../lib/quota.ts";
import { channels, connectionStore, startReplica, threads } from "../lib/replica.ts";
import { ThreadState } from "./thread-state.tsx";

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

function Sidebar({ pathname, status }: { pathname: string; status: Status | null }) {
  const { data, isReady } = useLiveQuery({
    query: (q) => q.from({ thread: threads }).orderBy(({ thread }) => thread.updatedAt, "desc"),
  });
  const { data: places } = useLiveQuery({
    query: (q) => q.from({ channel: channels }).orderBy(({ channel }) => channel.createdAt),
  });
  const { nameOf } = useBots();
  const now = Date.now();
  const needing = data.flatMap((thread) => {
    const need = needOf(thread, now);
    return need ? [{ thread, need }] : [];
  });
  const openChannel = data.find(({ id }) => pathname === `/chat/${id}`)?.channelId;
  const plain = data.filter((thread) => thread.channelId === undefined);
  const channelName = (id: string | undefined) => places.find((channel) => channel.id === id)?.name;
  return (
    <nav className="sidebar" aria-label="チャンネルと会話">
      <div className="sidebar-head">
        <span className="brand">Du et Yourself</span>
      </div>
      <div className="lists">
        {needing.length > 0 && (
          <section>
            <h2>あなたを待っています</h2>
            <ul className="threads">
              {needing.map(({ thread, need }) => (
                <Item key={thread.id} href={`/chat/${thread.id}`} pathname={pathname} title={thread.title}>
                  {channelName(thread.channelId) ?? nameOf(thread.botId)}<strong className="asking">{NEED_LABELS[need]}</strong>
                </Item>
              ))}
            </ul>
          </section>
        )}
        <section>
          <h2>チャンネル <Link href="/channel/new" aria-current={pathname === "/channel/new" ? "page" : undefined}>作る</Link></h2>
          <ul className="threads">
            {places.map((channel) => {
              const active = data.filter((thread) => thread.channelId === channel.id && thread.state !== "idle").length;
              return (
                <Item key={channel.id} href={`/channel/${channel.id}`} pathname={openChannel === channel.id ? `/channel/${channel.id}` : pathname} title={channel.name}>
                  {active > 0 && <strong className="busy">進行中 {active}</strong>}
                </Item>
              );
            })}
            {isReady && places.length === 0 && <li className="meta empty">チャンネルはまだありません</li>}
          </ul>
        </section>
        <section>
          <h2>会話 <Link href="/#new" aria-current={pathname === "/" ? "page" : undefined}>新しい会話</Link></h2>
          <ul className="threads">
            {plain.map((thread) => (
              <Item key={thread.id} href={`/chat/${thread.id}`} pathname={pathname} title={thread.title}>
                {nameOf(thread.botId)}<ThreadState thread={thread} />
              </Item>
            ))}
            {isReady && plain.length === 0 && <li className="meta empty">会話はまだありません</li>}
          </ul>
        </section>
        <ul className="threads">
          <Item href="/memory" pathname={pathname} title="覚えていること">どの会話でも使うこと</Item>
          <Item href="/schedule" pathname={pathname} title="予定">決めた時刻に始めることと、見張っているもの</Item>
        </ul>
      </div>
      {status && <StatusPanel status={status} />}
    </nav>
  );
}

function Item({ href, pathname, title, children }: { href: string; pathname: string; title: string; children: ReactNode }) {
  return (
    <li>
      <Link href={href} prefetch={false} aria-current={pathname === href ? "page" : undefined}>
        <span className="thread-title">{title}</span>
        <span className="meta">{children}</span>
      </Link>
    </li>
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
  const { runs, backlog, memoryUse, store, user, quotas, noticeProblems } = status;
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
        {noticeProblems.map(({ plugin, reason }) => (
          <div key={plugin} className="error">
            <dt>知らせ（{plugin}）が届いていません</dt>
            <dd>{reason}</dd>
          </div>
        ))}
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
