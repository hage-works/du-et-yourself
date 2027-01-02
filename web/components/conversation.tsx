"use client";

import { eq, safeRandomUUID, useLiveQuery } from "@tanstack/react-db";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ModelChoice } from "@du-et-yourself/core/records";
import type { MessageView } from "@du-et-yourself/core/views";
import { reasonOf } from "../lib/api.ts";
import { useBots } from "../lib/bots.ts";
import { timeOf } from "../lib/clock.ts";
import { useModels } from "../lib/models.ts";
import { drafts, loaded, messages, openThread, outgoing, resend, send, steps, stop, threads, type Outgoing } from "../lib/replica.ts";
import { timelineOf } from "../lib/steps.ts";
import { Composer } from "./composer.tsx";
import { labelOf, ModelPicker } from "./model-picker.tsx";
import { Markdown } from "./markdown.tsx";
import { STATE_LABELS } from "./shell.tsx";
import { Approval, Steps } from "./steps.tsx";

export function Conversation() {
  const threadId = usePathname().split("/")[2];
  if (!threadId) return <Missing />;
  // 会話を移ったら、書きかけの文やスクロールの位置を持ち越さない。
  return <Thread key={threadId} threadId={threadId} />;
}

function Missing() {
  return (
    <section className="notice-page">
      <p>この会話は見つかりません。</p>
      <Link href="/">新しい会話を始める</Link>
    </section>
  );
}

function Thread({ threadId }: { threadId: string }) {
  useEffect(() => void openThread(threadId), [threadId]);

  const { data: thread } = useLiveQuery({
    query: (q) => q.from({ thread: threads }).where(({ thread }) => eq(thread.id, threadId)).findOne(),
  });
  const { data: recorded } = useLiveQuery({
    query: (q) =>
      q.from({ message: messages })
        .where(({ message }) => eq(message.threadId, threadId))
        .orderBy(({ message }) => message.createdAt)
        .orderBy(({ message }) => message.id),
  });
  const { data: used } = useLiveQuery({
    query: (q) =>
      q.from({ step: steps })
        .where(({ step }) => eq(step.threadId, threadId))
        .orderBy(({ step }) => step.startedAt)
        .orderBy(({ step }) => step.id),
  });
  const { data: draft } = useLiveQuery({
    query: (q) => q.from({ draft: drafts }).where(({ draft }) => eq(draft.threadId, threadId)).findOne(),
  });
  const { data: sending } = useLiveQuery({
    query: (q) =>
      q.from({ row: outgoing }).where(({ row }) => eq(row.threadId, threadId)).orderBy(({ row }) => row.createdAt),
  });
  const { data: load } = useLiveQuery({
    query: (q) => q.from({ row: loaded }).where(({ row }) => eq(row.threadId, threadId)).findOne(),
  });
  const { bots, nameOf } = useBots();
  const models = useModels(thread?.state);
  const [picked, setPicked] = useState<ModelChoice | null>(null);

  if (load?.state === "missing" || (load?.state === "ready" && !thread && sending.length === 0)) return <Missing />;

  // 記録されたと確かめられるまでは、先に写しへ届いていても「送信中」のまま見せる。
  const unconfirmed = new Set(sending.map((row) => row.id));
  const botId = thread?.botId ?? sending[0]?.botId;
  const botName = botId ? nameOf(botId) : "";
  // 選び直すまでは、前の指示と同じ選び方を続ける。
  const llm = bots.find((bot) => bot.id === botId)?.llm;
  const choice = picked
    ?? recorded.findLast((message) => message.role === "user" && message.choice !== undefined)?.choice
    ?? sending.at(-1)?.choice
    ?? (llm === undefined ? null : { by: "person" as const, llm });
  const unanswered = thread?.state === "idle" && sending.length === 0 ? unansweredText(recorded) : null;
  const ask = (text: string) => {
    if (choice) send({ id: safeRandomUUID(), threadId, botId: null, text, choice });
  };
  const waiting = thread !== undefined && thread.state !== "idle" && !draft;
  return (
    <section className="conversation">
      <header>
        <Link href="/" className="back">会話の一覧</Link>
        <h1>{thread?.title ?? sending[0]?.text ?? ""}</h1>
        <span className="meta">{botName}</span>
      </header>
      <Scroller contentKey={`${recorded.length}:${used.length}:${used.at(-1)?.state}:${sending.length}:${draft?.text.length ?? 0}:${thread?.state}`}>
        {load?.state === "failed" && (
          <p className="error">
            過去のメッセージを読み込めませんでした。{load.error}
            <button type="button" onClick={() => void openThread(threadId, true)}>もう一度読み込む</button>
          </p>
        )}
        {(load === undefined || load.state === "loading") && <p className="meta">過去のメッセージを読み込んでいます</p>}
        <ol className="messages" aria-live="polite">
          {timelineOf(recorded.filter((message) => !unconfirmed.has(message.id)), used).map((entry) => {
            if (entry.type === "steps") return <Steps key={`steps:${entry.key}`} steps={entry.steps} />;
            if (entry.type === "approval") return <Approval key={`approval:${entry.step.id}`} step={entry.step} />;
            return <Message key={entry.message.id} message={entry.message} botName={botName} />;
          })}
          {sending.map((row) => <OutgoingMessage key={row.id} row={row} />)}
          {draft && (
            <li className="message bot">
              <span className="meta">{botName}・{STATE_LABELS[thread?.state === "stopping" ? "stopping" : "running"]}</span>
              <Markdown text={draft.text} />
            </li>
          )}
          {waiting && <li className="message bot"><span className="meta">{botName}・{STATE_LABELS[thread.state as "queued"]}</span></li>}
        </ol>
      </Scroller>
      <footer>
        {thread && thread.state !== "idle" && (
          <StopButton threadId={threadId} recorded={thread.state === "stopping" && !thread.$hasPendingWrites} />
        )}
        {unanswered !== null && choice && (
          <div className="stop">
            <button type="button" onClick={() => ask(unanswered)}>同じ指示を{labelOf(choice)}に送る</button>
          </div>
        )}
        <Composer
          label="指示"
          // 最初の指示が記録されるまで、続きの指示を受け付ける会話がない。
          disabled={!thread || !choice}
          onSend={ask}
        >
          {choice && <ModelPicker models={models} choice={choice} onChange={setPicked} />}
        </Composer>
      </footer>
    </section>
  );
}

function StopButton({ threadId, recorded }: { threadId: string; recorded: boolean }) {
  const [phase, setPhase] = useState<"ready" | "sending" | "sent">("ready");
  const [error, setError] = useState<string | null>(null);
  const onClick = () => {
    setPhase("sending");
    setError(null);
    stop(threadId).then(
      () => setPhase("sent"),
      (reason) => {
        setError(`停止を送れませんでした。${reasonOf(reason)}`);
        setPhase("ready");
      },
    );
  };
  if (phase === "sending") return <p className="stop" role="status">停止を送信中</p>;
  if (recorded) return <p className="stop" role="status">停止を記録しました。Bot が止まるのを待っています</p>;
  return (
    <div className="stop">
      {error && <span className="error">{error}</span>}
      <button type="button" onClick={onClick}>停止</button>
    </div>
  );
}

/** 最後が答えではなく知らせで終わっていれば、その前の、まだ答えのない指示。 */
function unansweredText(recorded: MessageView[]): string | null {
  if (recorded.at(-1)?.role !== "notice") return null;
  const { taskId } = recorded.at(-1)!;
  const before = recorded.findLastIndex((message) => message.role !== "user" && message.taskId !== taskId);
  const texts = recorded.slice(before + 1).filter((message) => message.role === "user").map((message) => message.text);
  return texts.length === 0 ? null : texts.join("\n\n");
}

function Message({ message, botName }: { message: MessageView; botName: string }) {
  const { role, text, createdAt, author, answeredBy } = message;
  return (
    <li className={`message ${role}`}>
      {role === "bot" ? <Markdown text={text} /> : <p className="text">{text}</p>}
      <span className="meta">
        {role === "bot" && `${botName}・`}
        {answeredBy && `${answeredBy.llm}${answeredBy.chosenBy === "ai" ? "（AI が選択）" : ""}・`}
        {author && `${author.name}・`}
        {timeOf(createdAt)}
        {role === "user" && "・記録済み"}
        {answeredBy?.reason && <span className="reason">選んだ理由: {answeredBy.reason}</span>}
      </span>
    </li>
  );
}

function OutgoingMessage({ row }: { row: Outgoing }) {
  return (
    <li className="message user sending">
      <p className="text">{row.text}</p>
      {row.error === null ? (
        <span className="meta">送信中</span>
      ) : (
        <span className="error">
          送信できませんでした。{row.error}
          <button type="button" onClick={() => resend(row.id)}>もう一度送る</button>
        </span>
      )}
    </li>
  );
}

/** 一番下を見ている間だけ、新しい内容に合わせて下へ送る。 */
function Scroller({ contentKey, children }: { contentKey: string; children: ReactNode }) {
  const element = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  useLayoutEffect(() => {
    if (atBottom.current) element.current?.scrollTo({ top: element.current.scrollHeight });
  }, [contentKey]);
  // 下の欄の高さが変わって見える範囲が縮んでも、一番下を見せ続ける。
  useEffect(() => {
    const target = element.current!;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) target.scrollTo({ top: target.scrollHeight });
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      className="scroller"
      ref={element}
      onScroll={({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
        atBottom.current = scrollHeight - scrollTop - clientHeight < 40;
      }}
    >
      {children}
    </div>
  );
}
