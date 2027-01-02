"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { StepView, ThreadView } from "@du-et-yourself/core/views";
import { api, reasonOf } from "../lib/api.ts";
import { decide } from "../lib/replica.ts";
import { fieldsOf, headlineOf, labelOfState, memoryChangeOf } from "../lib/steps.ts";
import { timeOf } from "../lib/clock.ts";
import { Markdown } from "./markdown.tsx";

/** 1 つの答えの中で使った道具。畳んでおき、いま何をしているかだけを見せる。 */
export function Steps({ steps }: { steps: StepView[] }) {
  const changes = steps.flatMap((step) => memoryChangeOf(step) ?? []);
  const last = steps.at(-1)!;
  const failed = steps.filter((step) => step.state === "failed" || step.state === "unknown").length;
  return (
    <li className="steps">
      <details>
        <summary>
          {last.state === "running"
            ? <span className="step-line"><strong>{last.tool}</strong><code>{headlineOf(last)}</code></span>
            : <>道具を {steps.length} 回使いました{failed > 0 && `（うち失敗 ${failed} 回）`}</>}
        </summary>
        <ol>{steps.map((step) => <Step key={step.id} step={step} />)}</ol>
      </details>
      {changes.map(({ text, channel }, index) => (
        <p key={index} className="remembered">{channel ? text : <Link href="/memory" prefetch={false}>{text}</Link>}</p>
      ))}
    </li>
  );
}

function Step({ step }: { step: StepView }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>
          <span className="step-line">
            <strong>{step.tool}</strong><code>{headlineOf(step)}</code>
            <span className={`state ${step.state}`}>{labelOfState(step.state)}</span>
          </span>
        </summary>
        {open && <StepBody step={step} />}
      </details>
    </li>
  );
}

function StepBody({ step }: { step: StepView }) {
  const output = useOutput(step);
  return (
    <div className="step-body">
      <pre>{fieldsOf(step.input).map(([name, value]) => (name ? `${name}: ${value}` : value)).join("\n")}</pre>
      {output && <pre>{output}</pre>}
    </div>
  );
}

/** 全文を取り、取れるまでと、期限を過ぎて消えた後は、記録に残した初めと終わりを見せる。 */
function useOutput({ id, state, output }: StepView): string | undefined {
  const [full, setFull] = useState<string | null>(null);
  useEffect(() => {
    if (state === "running" || state === "waiting") return;
    let current = true;
    api.stepOutput(id).then(({ output }) => { if (current) setFull(output); }, () => {});
    return () => { current = false; };
  }, [id, state]);
  return full ?? output;
}

/** 許可を求めるときに見せる、道具の入力の名前。ここにないものは、そのまま見せる。 */
const FIELD_LABELS: Record<string, string> = { repository: "リポジトリ", head: "ブランチ", base: "取り込む先", title: "題", body: "本文" };

/** 利用者の許可が要る道具。何をするかの全文を見せてから、許すか断るかを選ばせる。from は、別の会話で尋ねているときの、その会話。 */
export function Approval({ step, from }: { step: StepView; from?: ThreadView }) {
  const approval = step.approval!;
  const expired = useExpired(approval.expiresAt);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = (decision: "approve" | "reject") => {
    setSending(true);
    setError(null);
    decide(step.id, decision)
      .catch((reason) => setError(`返事を送れませんでした。${reasonOf(reason)}`))
      .finally(() => setSending(false));
  };
  const waiting = approval.state === "waiting";
  return (
    <li className={`approval ${waiting && !expired ? "waiting" : ""}`}>
      <p className="approval-title">{waiting && !expired ? "許可を待っています" : stateText(step, expired)}</p>
      {from && <Link href={`/chat/${from.id}`} prefetch={false}>{from.title}</Link>}
      <p>{approval.summary}</p>
      <details open={waiting && !expired}>
        <summary>中身</summary>
        <dl>
          {fieldsOf(approval.input).map(([name, value]) => (
            <div key={name}><dt>{FIELD_LABELS[name] ?? name}</dt><dd>{value}</dd></div>
          ))}
        </dl>
      </details>
      {step.output && <Markdown text={step.output} />}
      {waiting && !expired && (
        <div className="approval-buttons">
          <button type="submit" disabled={sending} onClick={() => answer("approve")}>許可する</button>
          <button type="button" disabled={sending} onClick={() => answer("reject")}>断る</button>
          <span className="meta">{timeOf(approval.expiresAt)} まで</span>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </li>
  );
}

function stateText({ state, approval }: StepView, expired: boolean): string {
  if (approval!.state === "waiting" && expired) return "期限が過ぎたので、行いません";
  if (state === "waiting") return "許可しました。行う順番を待っています";
  if (state === "running") return "許可しました。行っています";
  return labelOfState(state);
}

/** 画面を開いたままでも、期限を過ぎたらボタンを消す。 */
function useExpired(at: number): boolean {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at <= Date.now()) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [at]);
  return at <= now;
}
