"use client";

import { eq, safeRandomUUID, useLiveQuery } from "@tanstack/react-db";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { FileRef, ModelChoice } from "@du-et-yourself/core/records";
import type { ChannelView, MessageView, ModelView, ThreadView } from "@du-et-yourself/core/views";
import { reasonOf } from "../lib/api.ts";
import { useBots } from "../lib/bots.ts";
import { isAsking, REPORT_LABELS, withThreads } from "../lib/channels.ts";
import { timeOf } from "../lib/clock.ts";
import { effortLabel, usualOf, useModels } from "../lib/models.ts";
import { channels, drafts, loaded, messages, openThread, outgoing, resend, send, steps, stop, threads, type Outgoing } from "../lib/replica.ts";
import { timelineOf } from "../lib/steps.ts";
import { FileList } from "./attachments.tsx";
import { useViewing } from "../lib/viewing.ts";
import { ChannelTools } from "./channel.tsx";
import { Composer } from "./composer.tsx";
import { ModelPicker, nameOf as nameOfChoice } from "./model-picker.tsx";
import { Markdown } from "./markdown.tsx";
import { Approval, Steps } from "./steps.tsx";
import { STATE_LABELS, ThreadState } from "./thread-state.tsx";

/** 1 つの発言に付けられる数。Orchestrator の決まりに合わせる。 */
const MAX_FILES = 10;

export function Conversation() {
  const threadId = usePathname().split("/")[2];
  if (!threadId) return <Missing />;
  // 会話を移ったら、書きかけの文やスクロールの位置を持ち越さない。
  return <Thread key={threadId} threadId={threadId} />;
}

export function Missing({ what = "会話" }: { what?: string }) {
  return (
    <section className="notice-page">
      <p>この{what}は見つかりません。</p>
      <Link href="/">新しい会話を始める</Link>
    </section>
  );
}

/** channel があれば、そのチャンネルの司令役との会話。スレッドの動きと報告も、ここに出す。 */
export function Thread({ threadId, channel }: { threadId: string; channel?: ChannelView }) {
  useEffect(() => void openThread(threadId), [threadId]);
  useViewing(threadId);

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
  const { data: outbox } = useLiveQuery({ query: (q) => q.from({ row: outgoing }).orderBy(({ row }) => row.createdAt) });
  const sending = outbox.filter((row) => row.threadId === threadId
    || (channel !== undefined && row.start !== null && "channelId" in row.start && row.start.channelId === channel.id));
  // チャンネルに属さない会話でも、問い合わせの形は変えられないので、どれにも当たらない ID で引く。
  const channelId = channel?.id ?? thread?.channelId ?? "";
  const { data: parent } = useLiveQuery({
    query: (q) => q.from({ channel: channels }).where(({ channel }) => eq(channel.id, channelId)).findOne(),
  });
  const { data: siblings } = useLiveQuery({
    query: (q) => q.from({ thread: threads }).where(({ thread }) => eq(thread.channelId, channelId)),
  });
  const { data: waitingSteps } = useLiveQuery({
    query: (q) => q.from({ step: steps }).where(({ step }) => eq(step.state, "waiting")).orderBy(({ step }) => step.startedAt),
  });
  const { data: load } = useLiveQuery({
    query: (q) => q.from({ row: loaded }).where(({ row }) => eq(row.threadId, threadId)).findOne(),
  });
  const { bots, nameOf } = useBots();
  const models = useModels(thread?.state);
  const [picked, setPicked] = useState<ModelChoice | null>(null);

  if (load?.state === "missing" || (load?.state === "ready" && !thread && sending.length === 0)) return <Missing />;

  // 記録されたと確かめられるまでは、先に写しへ届いていても「送信中」のまま見せる。
  const unconfirmed = new Map(sending.map((row) => [row.id, row]));
  const arrived = new Set(recorded.map((message) => message.id));
  const start = sending[0]?.start;
  const botId = thread?.botId ?? channel?.leadBotId ?? (start && "botId" in start ? start.botId : undefined);
  const botName = botId ? nameOf(botId) : "";
  // 選び直すまでは、前の指示と同じ選び方を続ける。
  const bot = bots.find(({ id }) => id === botId);
  const choice = picked
    ?? asPerson(recorded.findLast((message) => message.choice !== undefined)?.choice)
    ?? sending.at(-1)?.choice
    ?? (bot ? usualOf(bot) : null);
  const unanswered = thread?.state === "idle" && sending.length === 0 ? unansweredOf(recorded) : null;
  const ask = (text: string, files: FileRef[]) => {
    if (choice) send({ id: safeRandomUUID(), threadId, start: null, text, files, choice });
  };
  const startThread = (text: string, files: FileRef[]) => {
    const worker = bots.find(({ id }) => id === channel?.workBotId);
    if (channel && worker) send({ id: safeRandomUUID(), threadId: safeRandomUUID(), start: { channelId: channel.id }, text, files, choice: picked ?? usualOf(worker) });
  };
  const work = channel ? siblings.filter(({ role }) => role === "work") : [];
  const asked = waitingSteps.flatMap((step) => {
    const from = work.find(({ id }) => id === step.threadId);
    return from && isAsking(step, Date.now()) ? [{ step, from }] : [];
  });
  // 起こしたスレッドは別に出すので、起こした道具は出さない。
  const timeline = withThreads(timelineOf(recorded, used.filter((step) => step.tool !== "start_thread" || step.state !== "done")), work);
  const waiting = thread !== undefined && thread.state !== "idle" && !draft;
  return (
    <section className="conversation">
      <header>
        <Link href="/" className="back">一覧</Link>
        {!channel && parent && <Link href={`/channel/${parent.id}`} className="parent">{parent.name}</Link>}
        <h1>{channel?.name ?? thread?.title ?? (sending[0]?.text || sending[0]?.files[0]?.name) ?? ""}</h1>
        <span className="meta">{botName}</span>
      </header>
      {channel && <ChannelTools channel={channel} />}
      <Scroller contentKey={`${timeline.length}:${asked.length}:${recorded.length}:${used.length}:${used.at(-1)?.state}:${sending.length}:${draft?.text.length ?? 0}:${thread?.state}`}>
        {load?.state === "failed" && (
          <p className="error">
            過去のメッセージを読み込めませんでした。{load.error}
            <button type="button" onClick={() => void openThread(threadId, true)}>もう一度読み込む</button>
          </p>
        )}
        {(load === undefined || load.state === "loading") && <p className="meta">過去のメッセージを読み込んでいます</p>}
        <ol className="messages" aria-live="polite">
          {timeline.map((entry) => {
            if (entry.type === "steps") return <Steps key={`steps:${entry.key}`} steps={entry.steps} />;
            if (entry.type === "approval") return <Approval key={`approval:${entry.step.id}`} step={entry.step} />;
            if (entry.type === "thread") return <StartedThread key={`thread:${entry.thread.id}`} thread={entry.thread} />;
            const row = unconfirmed.get(entry.message.id);
            if (row) return <OutgoingMessage key={row.id} row={row} />;
            return <Message key={entry.message.id} message={entry.message} botName={botName} models={models} />;
          })}
          {sending.filter((row) => !arrived.has(row.id)).map((row) => <OutgoingMessage key={row.id} row={row} />)}
          {draft && (
            <li className="message bot">
              <span className="meta">{botName}・{STATE_LABELS[thread?.state === "stopping" ? "stopping" : "running"]}</span>
              <Markdown text={draft.text} />
            </li>
          )}
          {waiting && <li className="message bot"><span className="meta">{botName}・{STATE_LABELS[thread.state as "queued"]}</span></li>}
          {asked.map(({ step, from }) => <Approval key={`asked:${step.id}`} step={step} from={from} />)}
        </ol>
      </Scroller>
      <footer>
        {thread && thread.state !== "idle" && (
          <StopButton threadId={threadId} recorded={thread.state === "stopping" && !thread.$hasPendingWrites} />
        )}
        {unanswered !== null && choice && (
          <div className="stop">
            <button type="button" onClick={() => ask(unanswered.text, unanswered.files)}>同じ指示を{nameOfChoice(models, choice)}に送る</button>
          </div>
        )}
        <Composer
          label={channel ? "司令役への指示" : "指示"}
          // 最初の指示が記録されるまで、続きの指示を受け付ける会話がない。
          disabled={!thread || !choice}
          onSend={ask}
          reader={bot && choice ? { bot: bot.name, placesFiles: bot.placesFiles, choice, models } : null}
          {...(channel && { another: { label: "スレッドで始める", onSend: startThread } })}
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
function unansweredOf(recorded: MessageView[]): { text: string; files: FileRef[] } | null {
  if (recorded.at(-1)?.role !== "notice") return null;
  const { taskId } = recorded.at(-1)!;
  // 司令役の説明とスレッドの報告は、答えではない。
  const before = recorded.findLastIndex(({ role, taskId: answered }) => !["user", "lead", "report", "event"].includes(role) && answered !== taskId);
  const asked = recorded.slice(before + 1);
  const said = asked.filter((message) => message.role === "user");
  const files = [...new Map(said.flatMap((message) => message.files ?? []).map((file) => [file.id, file])).values()].slice(0, MAX_FILES);
  if (said.length > 0) return { text: said.map((message) => message.text).filter((text) => text !== "").join("\n\n"), files };
  return asked.some(({ role }) => role === "lead" || role === "event") ? { text: "続けてください。", files } : null;
}

/** 司令役や予定が選んだモデルも、選び直すまでは続けて使う。 */
const asPerson = (choice: ModelChoice | undefined): ModelChoice | undefined => (choice === undefined || choice.by === "ai" ? choice : { ...choice, by: "person" });

/** チャンネルで起きたスレッド。 */
function StartedThread({ thread }: { thread: ThreadView }) {
  return (
    <li className="started">
      <Link href={`/chat/${thread.id}`} prefetch={false}>{thread.title}</Link>
      <ThreadState thread={thread} />
    </li>
  );
}

function Message({ message, botName, models }: { message: MessageView; botName: string; models: ModelView[] }) {
  const { role, text, createdAt, author, answeredBy, report, event, copiedFrom, files } = message;
  if (report) {
    return (
      <li className={`message report ${report.kind}`}>
        <p className="report-title"><Link href={`/chat/${report.threadId}`} prefetch={false}>{report.title}</Link>: {REPORT_LABELS[report.kind]}</p>
        <Markdown text={text} />
        {files && <FileList files={files} />}
        <span className="meta">{timeOf(createdAt)}</span>
      </li>
    );
  }
  if (event) {
    return (
      <li className="message event">
        <p className="report-title">{event.kind === "schedule" ? "予定" : "見張り"}: {event.title}</p>
        <p className="text">{text}</p>
        <span className="meta">{timeOf(createdAt)}・<Link href="/schedule" prefetch={false}>予定を見る</Link></span>
      </li>
    );
  }
  return (
    <li className={`message ${role}`}>
      {role === "bot" ? <Markdown text={text} /> : text !== "" && <p className="text">{text}</p>}
      {files && <FileList files={files} />}
      <span className="meta">
        {role === "bot" && `${botName}・`}
        {role === "lead" && "司令役から・"}
        {answeredBy && `${nameOfChoice(models, { by: "person", ...answeredBy }).trim()}${answeredBy.effort ? `（${effortLabel(answeredBy.effort)}）` : ""}${answeredBy.chosenBy === "ai" ? "（AI が選択）" : ""}・`}
        {author && `${author.name}・`}
        {timeOf(createdAt)}
        {role === "user" && (copiedFrom ? "・頼んだときの言葉" : "・記録済み")}
        {answeredBy?.reason && <span className="reason">選んだ理由: {answeredBy.reason}</span>}
      </span>
    </li>
  );
}

function OutgoingMessage({ row }: { row: Outgoing }) {
  return (
    <li className="message user sending">
      {row.text !== "" && <p className="text">{row.text}</p>}
      {row.files.length > 0 && <FileList files={row.files} />}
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
  const content = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const lastTop = useRef(0);
  useLayoutEffect(() => {
    if (atBottom.current) element.current?.scrollTo({ top: element.current.scrollHeight });
  }, [contentKey]);
  // 下の欄の高さが変わって見える範囲が縮んでも、字の形が届いて中身が伸びても、一番下を見せ続ける。
  useEffect(() => {
    const target = element.current!;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) target.scrollTo({ top: target.scrollHeight });
    });
    observer.observe(target);
    observer.observe(content.current!);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      className="scroller"
      ref={element}
      onScroll={({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
        // 下へ送った知らせが届く前に中身が伸びることがあるので、上へ動いたときだけ、読み返していると見なす。
        if (scrollHeight - scrollTop - clientHeight < 40) atBottom.current = true;
        else if (scrollTop < lastTop.current) atBottom.current = false;
        lastTop.current = scrollTop;
      }}
    >
      <div ref={content}>{children}</div>
    </div>
  );
}
