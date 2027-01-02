"use client";

import { safeRandomUUID } from "@tanstack/react-db";
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import type { MemoryView } from "@du-et-yourself/core/views";
import { api, reasonOf } from "../lib/api.ts";
import { useBots } from "../lib/bots.ts";
import { timeOf } from "../lib/clock.ts";
import { groupsOf, linesOf } from "../lib/memories.ts";

export function MemoryPage() {
  return (
    <section className="memory-page">
      <Link href="/" className="back">一覧</Link>
      <h1>覚えていること</h1>
      <p className="meta">あなたのどの会話でも使います。会話の中で Bot に「覚えて」と言っても足せます。1 つのチャンネルだけのことは、そのチャンネルの上の「覚えていること」にあります。</p>
      <Memories />
    </section>
  );
}

/** channelId がなければ、開いた人の、覚えていること。 */
export function Memories({ channelId }: { channelId?: string }) {
  const [memories, setMemories] = useState<MemoryView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    api.memories(channelId).then(
      (found) => { if (current) { setMemories(found); setError(null); } },
      (reason) => { if (current) setError(`読み込めませんでした。${reasonOf(reason)}`); },
    );
    return () => { current = false; };
  }, [channelId, attempt]);

  if (memories === null) {
    return error === null ? <p className="meta">読み込んでいます</p>
      : <p className="error">{error}<button type="button" onClick={() => setAttempt(attempt + 1)}>もう一度読み込む</button></p>;
  }
  const put = (changed: MemoryView[]) => setMemories((before) => [...changed, ...(before ?? []).filter(({ id }) => !changed.some((memory) => memory.id === id))]);
  const topics = [...new Set(memories.flatMap(({ topic }) => topic ?? []))];
  return (
    <div className="memories">
      <AddForm topics={topics} onAdd={(items, topic) => api.addMemories({ items, topic, ...(channelId !== undefined && { channelId }) }).then(put)} />
      {memories.length === 0 && <p className="meta">まだ何も覚えていません</p>}
      {groupsOf(memories).map(({ title, note, memories }) => (
        <section key={title}>
          <h2>{title}</h2>
          <p className="meta">{note}</p>
          <ul>
            {memories.map((memory) => (
              <Item
                key={memory.id} memory={memory} topics={topics}
                onChange={(input) => api.changeMemory(memory.id, input).then((changed) => put([changed]))}
                onForget={() => api.forgetMemory(memory.id).then(() => setMemories((before) => (before ?? []).filter(({ id }) => id !== memory.id)))}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function AddForm({ topics, onAdd }: { topics: string[]; onAdd: (items: { id: string; text: string }[], topic: string) => Promise<void> }) {
  const [text, setText] = useState("");
  const [topic, setTopic] = useState("");
  const { sending, error, run } = useSending("足せませんでした");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    run(onAdd(linesOf(text).map((text) => ({ id: safeRandomUUID(), text })), topic).then(() => setText("")));
  };
  return (
    <form className="memory-form" onSubmit={submit}>
      <label>
        決まりを足す
        <textarea value={text} rows={3} onChange={(event) => setText(event.target.value)} placeholder="1 行に 1 つ" />
      </label>
      <TopicField value={topic} topics={topics} onChange={setTopic} />
      <div className="form-end">
        {error && <span className="error">{error}</span>}
        <button type="submit" disabled={sending || linesOf(text).length === 0}>足す</button>
      </div>
    </form>
  );
}

function TopicField({ value, topics, onChange, required = false }: { value: string; topics: string[]; onChange: (value: string) => void; required?: boolean }) {
  const [list] = useState(() => `topics-${safeRandomUUID()}`);
  return (
    <label>
      {required ? "話題" : "使う場面（空なら、いつも守る）"}
      <input value={value} list={list} maxLength={40} required={required} onChange={(event) => onChange(event.target.value)} />
      <datalist id={list}>{topics.map((topic) => <option key={topic} value={topic} />)}</datalist>
    </label>
  );
}

function Item({ memory, topics, onChange, onForget }: {
  memory: MemoryView; topics: string[]; onChange: (input: { text?: string; topic?: string; shared?: true }) => Promise<void>; onForget: () => Promise<void>;
}) {
  const { nameOf } = useBots();
  const [editing, setEditing] = useState(false);
  const { sending, error, run } = useSending("変えられませんでした");
  const { text, quote, kind, area, threadId, botId, updatedAt } = memory;
  if (editing) return <li><EditForm memory={memory} topics={topics} onSave={(input) => onChange(input).then(() => setEditing(false))} onCancel={() => setEditing(false)} /></li>;
  return (
    <li>
      <p>{text}</p>
      {quote !== undefined && quote !== text && <blockquote>{quote}</blockquote>}
      <p className="meta">
        {kind === "note" ? "Bot のメモ" : quote === undefined ? "あなたが書いた決まり" : "あなたが言った決まり"}・{timeOf(updatedAt)}
        {threadId !== undefined && <>・<Link href={`/chat/${threadId}`} prefetch={false}>覚えた会話</Link></>}
        {area !== undefined && `・区画「${area}」の Bot だけが読めます`}
      </p>
      <div className="memory-buttons">
        <button type="button" disabled={sending} onClick={() => setEditing(true)}>直す</button>
        <button type="button" disabled={sending} onClick={() => run(onForget())}>忘れる</button>
        {area !== undefined && <button type="button" disabled={sending} onClick={() => run(onChange({ shared: true }))}>どの Bot にも渡す</button>}
        {error && <span className="error">{error}</span>}
        {area !== undefined && botId !== undefined && <span className="meta">{nameOf(botId)}が覚えました</span>}
      </div>
    </li>
  );
}

function EditForm({ memory, topics, onSave, onCancel }: {
  memory: MemoryView; topics: string[]; onSave: (input: { text: string; topic: string }) => Promise<void>; onCancel: () => void;
}) {
  const [text, setText] = useState(memory.text);
  const [topic, setTopic] = useState(memory.topic ?? "");
  const { sending, error, run } = useSending("保存できませんでした");
  return (
    <form className="memory-form" onSubmit={(event) => { event.preventDefault(); run(onSave({ text, topic })); }}>
      <label>内容<textarea value={text} rows={2} maxLength={300} required onChange={(event) => setText(event.target.value)} /></label>
      <TopicField value={topic} topics={topics} required={memory.kind === "note"} onChange={setTopic} />
      <div className="form-end">
        {error && <span className="error">{error}</span>}
        <button type="button" onClick={onCancel}>やめる</button>
        <button type="submit" disabled={sending || text.trim() === ""}>保存</button>
      </div>
    </form>
  );
}

/** 送っている間はボタンを押せなくし、断られたら理由を出す。 */
function useSending(failed: string) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (work: Promise<void>) => {
    setSending(true);
    setError(null);
    work.catch((reason) => setError(`${failed}。${reasonOf(reason)}`)).finally(() => setSending(false));
  };
  return { sending, error, run };
}
