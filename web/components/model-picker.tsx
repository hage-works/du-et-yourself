"use client";

import type { ModelChoice } from "@du-et-yourself/core/records";
import type { ModelView } from "@du-et-yourself/core/views";
import { leftOf, nameOfWindow } from "../lib/quota.ts";

type Props = { models: ModelView[]; choice: ModelChoice; onChange: (choice: ModelChoice) => void };

// models の名前は空にできないので、ぶつからない。
const AI = "";

export function labelOf(choice: ModelChoice): string {
  return choice.by === "ai" ? " AI の選ぶモデル" : ` ${choice.llm} `;
}

/** この指示に答えるモデルを、人が選ぶか、AI に選ばせるか。材料は見せるだけで、使えないモデルも選べる。 */
export function ModelPicker({ models, choice, onChange }: Props) {
  // 選ぶ余地がなければ出さない。
  if (models.length < 2) return null;
  const picked = choice.by === "person" ? models.find((model) => model.name === choice.llm) : undefined;
  const asleep = models.filter((model) => !model.availability.ready && (choice.by === "ai" || model === picked));
  return (
    <div className="models">
      <label>
        答えるモデル{" "}
        <select
          value={choice.by === "ai" ? AI : choice.llm}
          onChange={({ target: { value } }) => onChange(value === AI ? { by: "ai" } : { by: "person", llm: value })}
        >
          {models.map(({ name, availability }) => (
            <option key={name} value={name}>{name}{availability.ready ? "" : "（今は使えません）"}</option>
          ))}
          {choice.by === "person" && !picked && <option value={choice.llm}>{choice.llm}（設定にありません）</option>}
          <option value={AI}>AI に選ばせる</option>
        </select>
      </label>
      <span className="meta">
        {choice.by === "ai" ? "指示の中身と各モデルの状態を見て、AI が決めます。1 回多く呼びます" : picked && detailOf(picked)}
      </span>
      {asleep.map(({ name, availability }) => (
        <span key={name} className="unavailable" role="status">{name}: {!availability.ready && availability.reason}</span>
      ))}
    </div>
  );
}

function detailOf({ model, description, used, limit, tools, quota }: ModelView): string {
  const left = quota?.windows.map((window) => `${nameOfWindow(window)}の残り ${leftOf(window, Date.now()).text}`) ?? [];
  return [model, ...left, `今日 ${used} / ${limit} 回`, ...(tools.includes("web") ? [] : ["Web は調べられません"]), ...(description ? [description] : [])].join("・");
}
