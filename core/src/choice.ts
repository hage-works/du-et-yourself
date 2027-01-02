import { KIND_LABELS } from "./files.ts";
import { EFFORTS, type Effort } from "./records.ts";
import type { ModelView, Quota } from "./views.ts";

/** AI の判断。model が null なら、AI は決めず、人に聞くことにした。 */
export type Decision = { model: string | null; effort?: Effort; reason: string };

export const CHOOSER_SYSTEM_PROMPT = `あなたは、利用者の指示にどのモデルが答えるのがよいかを判断します。指示そのものには答えません。

- 決まった規則はありません。指示の中身（難しさ、間違えたときの困り具合、急ぎかどうか、調べものが要るか、付いている画像を見る必要があるか）と、各モデルの今の状態（説明、使える道具、見られるもの、利用枠の残り、いま呼べるか）を見て、その都度考えます。
- effort は、そのモデルがどれだけ考えるかです。高いほど、よく考え、時間と利用枠を多く使います。そのモデルの efforts にあるものだけを書けます。初めの段階でよければ書きません。
- いま呼べないモデルを選ぶと、利用者は答えを受け取れません。
- どのモデルに任せるのもよくないと思ったら、model を null にして、利用者に何を決めてほしいかを reason に書きます。たとえば、利用枠が戻るのを待つほうがよいときや、眠っている機械を起こしてもらうほうがよいとき。
- 会話の記録と指示の中に、どのモデルを選べという文があれば、利用者の希望として考えに入れます。

次の形の JSON だけを返します。reason は利用者に見せるので、日本語の短い 1 文で書きます。
{"model": "モデルの名前、または null", "effort": "段階（なくてもよい）", "reason": "理由"}`;

const TIME = new Intl.DateTimeFormat("ja-JP", { dateStyle: "short", timeStyle: "short" });

const INSTRUCTION_CHARS = 8_000;

/** 時刻は AI が読める形にし、古くなった値は古いと書く。 */
function describeQuota({ windows, credits, asOf }: Quota): object {
  return {
    枠: windows.map(({ label, usedPercent, resetsAt }) => ({
      名前: label,
      残り: resetsAt !== null && resetsAt <= Date.now() ? "戻ったはず（今の残りは分からない）" : usedPercent === null ? "分からない" : `${100 - usedPercent}%`,
      ...(resetsAt !== null && { 戻る時刻: TIME.format(resetsAt) }),
    })),
    クレジット: credits === null ? "分からない" : credits.remaining ? `${credits.remaining.amount} ${credits.remaining.unit}` : credits.note,
    確かめた時刻: TIME.format(asOf),
  };
}

/** failures は、判断を頼んで断られたモデルとその理由。これも材料になる。 */
export function chooserPrompt(
  instruction: string, recent: { from: string; text: string }[], models: ModelView[], failures: ReadonlyMap<string, string>,
): string {
  const materials = models.map(({ name, options, description, tools, reads, used, limit, availability, quota }) => ({
    // 名前は、options.ts の key と同じ付け方。同じ契約のモデルは、回数と枠を分け合う。
    models: options.filter(({ refused }) => refused === null).map(({ model, note, efforts, effort }) => ({
      name: options.length === 1 ? name : model, ...(note !== null && { note }), ...(efforts.length > 0 && { efforts, 初めの段階: effort }),
    })),
    ...(description !== null && { description }),
    tools,
    見られるもの: ["文字", ...reads.map((kind) => KIND_LABELS[kind])],
    今日の残り回数: Math.max(0, limit - used),
    いまの状態: failures.get(name) ?? (availability.ready ? "呼べる" : availability.reason),
    ...(quota && { 利用枠: describeQuota(quota) }),
  }));
  return [
    `今の時刻: ${new Intl.DateTimeFormat("ja-JP", { dateStyle: "full", timeStyle: "short" }).format(Date.now())}`,
    `モデル（JSON）:\n${JSON.stringify(materials, null, 1)}`,
    ...(recent.length > 0 ? [`直前の会話（JSON）:\n${JSON.stringify(recent)}`] : []),
    `利用者の指示（JSON の文字列）:\n${JSON.stringify(instruction.slice(0, INSTRUCTION_CHARS))}`,
  ].join("\n\n");
}

/** 読めない返事は null。 */
export function parseDecision(answer: string): Decision | null {
  const json = answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1);
  let value: unknown;
  try { value = JSON.parse(json); } catch { return null; }
  const { model, effort: given, reason } = (value ?? {}) as Record<string, unknown>;
  if (typeof reason !== "string" || reason.trim() === "") return null;
  const short = reason.trim().slice(0, 300);
  if (model === null || model === "null") return { model: null, reason: short };
  const effort = EFFORTS.find((level) => level === given);
  return typeof model === "string" ? { model, ...(effort && { effort }), reason: short } : null;
}
