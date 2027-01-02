import { useEffect, useState } from "react";
import { EFFORTS, type Effort, type ModelChoice } from "@du-et-yourself/core/records";
import type { BotView, ModelView } from "@du-et-yourself/core/views";
import { api } from "./api.ts";

const INTERVAL_MS = 15_000;

/** モデルを選ぶための材料。見えている間だけ取り直す。refreshKey が変わったときも取り直す。 */
export function useModels(refreshKey?: string): ModelView[] {
  const [models, setModels] = useState<ModelView[]>([]);
  useEffect(() => {
    let active = true;
    const update = () => {
      if (document.visibilityState === "hidden") return;
      // 取れない間は、最後に取れたものを見せる。つながっていないことは、画面の上に出している。
      api.models().then((next) => { if (active) setModels(next); }, () => {});
    };
    update();
    const timer = setInterval(update, INTERVAL_MS);
    document.addEventListener("visibilitychange", update);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [refreshKey]);
  return models;
}

type Picked = Exclude<ModelChoice, { by: "ai" }>;
export type Option = ModelView["options"][number];

/** 選んでいるモデル。設定から外れていれば undefined。 */
export function optionOf(models: ModelView[], { llm, model }: Picked): { view: ModelView; option: Option } | undefined {
  const view = models.find(({ name }) => name === llm);
  const option = view?.options.find((candidate) => model === undefined ? true : candidate.model === model);
  return view && option && { view, option };
}

/** 一覧に出す名前。1 つの契約にモデルが 1 つだけなら、設定に書いた名前を出す。 */
export const labelOf = (view: ModelView, option: Option): string => (view.options.length === 1 ? view.name : option.name);

/** モデルを選び直したとき。エフォートは、新しいモデルも対応していれば続け、なければそのモデルの初めの段階にする。 */
export function pickModel(models: ModelView[], before: ModelChoice, llm: string, model: string): ModelChoice {
  const option = optionOf(models, { by: "person", llm, model })?.option;
  const kept = before.by === "ai" ? undefined : before.effort;
  const effort = kept !== undefined && option?.efforts.includes(kept) ? kept : option?.effort;
  return { by: "person", llm, model, ...(effort && { effort }) };
}

/** Bot のいつものモデル。 */
export const usualOf = ({ llm, model, effort }: BotView): ModelChoice => ({ by: "person", llm, model, ...(effort && { effort }) });

const EFFORT_LABELS: Record<Effort, string> = { low: "低い", medium: "中くらい", high: "高い", xhigh: "とても高い", max: "最大" };
export const effortLabel = (effort: Effort) => EFFORT_LABELS[effort];
export const effortsOf = ({ efforts }: Option): Effort[] => EFFORTS.filter((effort) => efforts.includes(effort));
