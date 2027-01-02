"use client";

import { eq, safeRandomUUID, useLiveQuery } from "@tanstack/react-db";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import type { ChannelView, ThreadView } from "@du-et-yourself/core/views";
import { reasonOf, type ChannelInput } from "../lib/api.ts";
import { useBots } from "../lib/bots.ts";
import { arrange } from "../lib/channels.ts";
import { channels, createChannel, threads, updateChannel } from "../lib/replica.ts";
import { Missing, Thread } from "./conversation.tsx";
import { Memories } from "./memories.tsx";
import { ThreadState } from "./thread-state.tsx";

/** 開いたときに見せるスレッドの数。 */
const SHOWN = 8;

export function ChannelPage() {
  const id = usePathname().split("/")[2] ?? "";
  const { data: channel, isReady } = useLiveQuery({
    query: (q) => q.from({ channel: channels }).where(({ channel }) => eq(channel.id, id)).findOne(),
  });
  if (!channel) return isReady ? <Missing what="チャンネル" /> : <p className="loading">読み込んでいます</p>;
  return <Thread key={id} threadId={channel.leadThreadId} channel={channel} />;
}

/** チャンネルの名前の下に置く、スレッドの一覧と設定。 */
export function ChannelTools({ channel }: { channel: ChannelView }) {
  const { data } = useLiveQuery({
    query: (q) => q.from({ thread: threads }).where(({ thread }) => eq(thread.channelId, channel.id)),
  });
  const [editing, setEditing] = useState(false);
  const [remembering, setRemembering] = useState(false);
  const all = arrange(data.filter((thread) => thread.role === "work"));
  const active = all.filter((thread) => thread.state !== "idle").length;
  const shown = Math.max(SHOWN, active);
  return (
    <div className="channel-tools">
      {all.length > 0 && (
        <details>
          <summary>スレッド {all.length}{active > 0 && `（進行中 ${active}）`}</summary>
          <ThreadList threads={all.slice(0, shown)} />
          {all.length > shown && (
            <details>
              <summary>ほか {all.length - shown} 個</summary>
              <ThreadList threads={all.slice(shown)} />
            </details>
          )}
        </details>
      )}
      <details onToggle={(event) => setRemembering(event.currentTarget.open)}>
        <summary>覚えていること</summary>
        {remembering && <Memories channelId={channel.id} />}
      </details>
      <details open={editing} onToggle={(event) => setEditing(event.currentTarget.open)}>
        <summary>設定</summary>
        {editing && <ChannelForm channel={channel} submitLabel="保存" onSubmit={(input) => updateChannel(channel.id, input).then(() => setEditing(false))} />}
      </details>
    </div>
  );
}

function ThreadList({ threads }: { threads: ThreadView[] }) {
  return (
    <ul>
      {threads.map((thread) => (
        <li key={thread.id}>
          <Link href={`/chat/${thread.id}`} prefetch={false}>{thread.title}</Link> <ThreadState thread={thread} />
        </li>
      ))}
    </ul>
  );
}

export function NewChannel() {
  const router = useRouter();
  // 返事が届かずに送り直しても、同じチャンネルになるようにする。
  const [ids] = useState(() => ({ id: safeRandomUUID(), leadThreadId: safeRandomUUID() }));
  return (
    <section className="new-thread">
      <Link href="/" className="back">一覧</Link>
      <h1>新しいチャンネル</h1>
      <p className="meta">司令役と話す場所です。作業は、司令役がスレッドに分けて進めます。</p>
      <ChannelForm submitLabel="作る" onSubmit={(input) => createChannel(ids, input).then(() => router.push(`/channel/${ids.id}`))} />
    </section>
  );
}

function ChannelForm({ channel, submitLabel, onSubmit }: { channel?: ChannelView; submitLabel: string; onSubmit: (input: ChannelInput) => Promise<void> }) {
  const { bots } = useBots();
  const [name, setName] = useState(channel?.name ?? "");
  const [topic, setTopic] = useState(channel?.topic ?? "");
  const [chosen, setChosen] = useState<Pick<ChannelInput, "leadBotId" | "workBotId">>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const botOf = (role: "lead" | "work") => chosen[`${role}BotId`] ?? channel?.[`${role}BotId`] ?? bots.find((bot) => bot.usualFor.includes(role))?.id ?? "";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSending(true);
    setError(null);
    onSubmit({ name, topic, ...chosen })
      .catch((reason) => setError(`${submitLabel === "作る" ? "作れませんでした" : "保存できませんでした"}。${reasonOf(reason)}`))
      .finally(() => setSending(false));
  };
  return (
    <form className="channel-form" onSubmit={submit}>
      <label>名前<input value={name} maxLength={60} required onChange={(event) => setName(event.target.value)} /></label>
      <label>
        目的と決まり
        <textarea value={topic} maxLength={4_000} rows={4} onChange={(event) => setTopic(event.target.value)} />
        <span className="meta">このチャンネルのどの会話でも、毎回モデルに伝えます</span>
      </label>
      {bots.length > 1 && (["lead", "work"] as const).map((role) => (
        // 司令役を替えると、会話の続きが別の Bot の指示で答えられてしまうので、作った後は替えない。
        <label key={role}>
          {role === "lead" ? "司令役" : "スレッドで作業する Bot"}
          <select value={botOf(role)} disabled={role === "lead" && channel !== undefined} onChange={(event) => setChosen({ ...chosen, [`${role}BotId`]: event.target.value })}>
            {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
          </select>
        </label>
      ))}
      <div className="form-end">
        {error && <span className="error">{error}</span>}
        <button type="submit" disabled={sending || name.trim() === ""}>{submitLabel}</button>
      </div>
    </form>
  );
}
