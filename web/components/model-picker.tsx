"use client";

import type { Effort, ModelChoice } from "@du-et-yourself/core/records";
import type { ModelView } from "@du-et-yourself/core/views";
import { effortLabel, effortsOf, labelOf, optionOf, pickModel, type Option } from "../lib/models.ts";
import { leftOf, nameOfWindow } from "../lib/quota.ts";

type Props = { models: ModelView[]; choice: ModelChoice; onChange: (choice: ModelChoice) => void };

const AI = "ai";
const valueOf = (llm: string, model: string) => JSON.stringify([llm, model]);

export function nameOf(models: ModelView[], choice: ModelChoice): string {
  if (choice.by === "ai") return " AI の選ぶモデル";
  const found = optionOf(models, choice);
  return ` ${found ? labelOf(found.view, found.option) : (choice.model ?? choice.llm)} `;
}

/** この指示に答えるモデルとエフォートを、人が選ぶか、AI に選ばせるか。眠っている機械のモデルも選べる。契約で使えないと分かったモデルは選べない。 */
export function ModelPicker({ models, choice, onChange }: Props) {
  // 選ぶ余地がなければ出さない。
  if (models.length === 0 || (models.length === 1 && models[0]!.options.length === 1 && models[0]!.options[0]!.efforts.length === 0)) return null;
  const picked = choice.by === "ai" ? undefined : optionOf(models, choice);
  const asleep = models.filter((model) => !model.availability.ready && (choice.by === "ai" || model === picked?.view));
  const change = (value: string) => {
    if (value === AI) return onChange({ by: "ai" });
    const [llm, model] = JSON.parse(value) as [string, string];
    onChange(pickModel(models, choice, llm, model));
  };
  return (
    <div className="models">
      <label>
        答えるモデル{" "}
        <select value={choice.by === "ai" ? AI : valueOf(choice.llm, picked?.option.model ?? choice.model ?? "")} onChange={({ target }) => change(target.value)}>
          {models.flatMap((view) => view.options.map((option) => (
            <option key={valueOf(view.name, option.model)} value={valueOf(view.name, option.model)} disabled={option.refused !== null}>
              {labelOf(view, option)}{option.refused !== null ? `（${option.refused}）` : view.availability.ready ? "" : "（今は使えません）"}
            </option>
          )))}
          {choice.by !== "ai" && !picked && <option value={valueOf(choice.llm, choice.model ?? "")}>{choice.model ?? choice.llm}（設定にありません）</option>}
          <option value={AI}>AI に選ばせる</option>
        </select>
      </label>
      {choice.by !== "ai" && picked && picked.option.efforts.length > 0 && (
        <label>
          エフォート{" "}
          <select value={choice.effort ?? picked.option.effort ?? ""} onChange={({ target }) => onChange({ ...choice, model: picked.option.model, effort: target.value as Effort })}>
            {effortsOf(picked.option).map((effort) => (
              <option key={effort} value={effort}>{effortLabel(effort)}（{effort}{effort === picked.option.effort ? "、標準" : ""}）</option>
            ))}
          </select>
        </label>
      )}
      <span className="meta">
        {choice.by === "ai" ? "指示の中身と各モデルの状態を見て、AI がモデルとエフォートを決めます。1 回多く呼びます" : picked && detailOf(picked.view, picked.option)}
      </span>
      {asleep.map(({ name, availability }) => (
        <span key={name} className="unavailable" role="status">{name}: {!availability.ready && availability.reason}</span>
      ))}
    </div>
  );
}

function detailOf({ name, description, used, limit, tools, quota, options }: ModelView, { model, note }: Option): string {
  const left = quota?.windows.map((window) => `${nameOfWindow(window)}の残り ${leftOf(window, Date.now()).text}`) ?? [];
  return [
    ...(note === null ? [] : [note]), ...left, `今日 ${used} / ${limit} 回${options.length > 1 ? `（${name} の合計）` : ""}`, ...(tools.includes("web") ? [] : ["Web は調べられません"]),
    ...(description ? [description] : []), model,
  ].join("・");
}
