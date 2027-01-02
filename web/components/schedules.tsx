"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { ScheduleView, WatchView } from "@du-et-yourself/core/views";
import { api, reasonOf } from "../lib/api.ts";
import { useBots } from "../lib/bots.ts";
import { timeOf } from "../lib/clock.ts";
import { effortLabel } from "../lib/models.ts";
import { useSending } from "../lib/sending.ts";

const INTERVAL_MS = 15_000;

export function SchedulePage() {
  const [found, setFound] = useState<{ schedules: ScheduleView[]; watches: WatchView[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const reload = () => setAttempt((before) => before + 1);
  useEffect(() => {
    let current = true;
    const load = () => Promise.all([api.schedules(), api.watches()]).then(
      ([schedules, watches]) => { if (current) { setFound({ schedules, watches }); setError(null); } },
      (reason) => { if (current) setError(`読み込めませんでした。${reasonOf(reason)}`); },
    );
    load();
    const timer = setInterval(() => { if (document.visibilityState === "visible") load(); }, INTERVAL_MS);
    return () => { current = false; clearInterval(timer); };
  }, [attempt]);

  return (
    <section className="memory-page">
      <Link href="/" className="back">一覧</Link>
      <h1>予定</h1>
      <p className="meta">会話の中で「平日の 9 時に調べて」「30 分後に教えて」のように頼むと、ここに並びます。くり返しの予定は、回ごとに新しい会話で始まります。</p>
      {error && <p className="error">{error}<button type="button" onClick={reload}>もう一度読み込む</button></p>}
      {found === null ? error === null && <p className="meta">読み込んでいます</p> : (
        <div className="memories">
          <section>
            <h2>決めた時刻に始めること</h2>
            {found.schedules.length === 0 && <p className="meta">予定はありません</p>}
            <ul>{found.schedules.map((schedule) => <ScheduleItem key={schedule.id} schedule={schedule} onChanged={reload} />)}</ul>
          </section>
          <section>
            <h2>見張っているもの</h2>
            <p className="meta">変わったら、その会話の Bot が続きを始めます</p>
            {found.watches.length === 0 && <p className="meta">見張っているものはありません</p>}
            <ul>{found.watches.map((watch) => <WatchItem key={watch.id} watch={watch} onChanged={reload} />)}</ul>
          </section>
        </div>
      )}
    </section>
  );
}

function ScheduleItem({ schedule, onChanged }: { schedule: ScheduleView; onChanged: () => void }) {
  const { nameOf } = useBots();
  const { sending, error, run } = useSending("変えられませんでした");
  const { id, title, prompt, whenText, state, nextAt, lastAt, lastThreadId, threadId, botId, pick } = schedule;
  const change = (work: Promise<unknown>) => run(work.then(onChanged));
  return (
    <li className={state === "off" ? "paused" : undefined}>
      <p><strong>{title}</strong>・{whenText}</p>
      <p>{prompt}</p>
      <p className="meta">
        {nextAt === null ? "止めています" : `次は ${timeOf(nextAt)}`}・{nameOf(botId)}{pick !== undefined && `・${pick.model ?? pick.llm}${pick.effort ? `（${effortLabel(pick.effort)}）` : ""}`}
        ・<Link href={`/chat/${threadId}`} prefetch={false}>頼んだ会話</Link>
        {lastAt !== undefined && lastThreadId !== undefined && <>・<Link href={`/chat/${lastThreadId}`} prefetch={false}>前の回（{timeOf(lastAt)}）</Link></>}
      </p>
      <div className="memory-buttons">
        {state === "on"
          ? <>
            <button type="button" disabled={sending} onClick={() => change(api.changeSchedule(id, "run"))}>今すぐ始める</button>
            <button type="button" disabled={sending} onClick={() => change(api.changeSchedule(id, "pause"))}>止める</button>
          </>
          : <button type="button" disabled={sending} onClick={() => change(api.changeSchedule(id, "resume"))}>また動かす</button>}
        <button type="button" disabled={sending} onClick={() => change(api.deleteSchedule(id))}>消す</button>
        {error && <span className="error">{error}</span>}
      </div>
    </li>
  );
}

function WatchItem({ watch, onChanged }: { watch: WatchView; onChanged: () => void }) {
  const { sending, error, run } = useSending("やめられませんでした");
  return (
    <li>
      <p><strong>{watch.title}</strong></p>
      <p className="meta">{timeOf(watch.startedAt)} から・最後に変わったのは {timeOf(watch.changedAt)}・<Link href={`/chat/${watch.threadId}`} prefetch={false}>会話</Link></p>
      <div className="memory-buttons">
        <button type="button" disabled={sending} onClick={() => run(api.deleteWatch(watch.id).then(onChanged))}>見張りをやめる</button>
        {error && <span className="error">{error}</span>}
      </div>
    </li>
  );
}
