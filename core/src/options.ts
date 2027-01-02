import { enum as choice } from "zod";
import type { BotConfig, Config } from "./config.ts";
import type { ModelSpec } from "./ports.ts";
import { EFFORTS, type Effort, type ModelPick } from "./records.ts";
import { ConfigError } from "./settings.ts";

/** 選べるモデル 1 つ。設定の models の 1 つが、同じ契約で使えるモデルをいくつも持つことがある。 */
export type ModelOption = ModelSpec & {
  /** モデルに選ばせるときの名前。全部の選択肢の中で重ならない。 */
  key: string;
  /** 設定の models の名前。枠と回数の上限は、これごとに 1 つ。 */
  llm: string;
};

/** どのモデルに、どのエフォートで答えさせるか。 */
export type Resolved = { llm: string; model: string; effort?: Effort };

/** プラグインが知っているモデルと、設定の choices から、選べるモデルを決める。Orchestrator を始めるときに 1 回だけ呼ぶ。 */
export function fillOptions(config: Config, plugins: ReadonlyMap<string, { models?: readonly ModelSpec[] }>): void {
  for (const [llm, model] of Object.entries(config.models)) {
    const specs = plugins.get(llm)?.models ?? [];
    const ids = new Set([model.model, ...(model.choices ?? specs.filter(({ byName }) => !byName).map(({ id }) => id))]);
    model.options = [...ids].map((id) => specs.find((spec) => spec.id === id) ?? { id, name: id, efforts: [] });
  }
  const keys = optionsOf(config).map(({ key }) => key);
  const twice = keys.find((key, index) => keys.indexOf(key) !== index);
  if (twice !== undefined) throw new ConfigError(`models に、同じモデル ${twice} が 2 つあります`);
  for (const [llm, { effort }] of Object.entries(config.models)) {
    if (effort !== undefined && !optionsOf(config).some((option) => option.llm === llm && option.efforts.includes(effort))) throw new ConfigError(`models.${llm}.effort の ${effort} に対応しているモデルがありません`);
  }
  for (const { id, llm, model, effort } of config.bots) {
    const option = find(config, llm, model ?? config.models[llm]!.model);
    if (!option) throw new ConfigError(`Bot「${id}」の model の ${model} は、models.${llm} で選べません`);
    if (effort !== undefined && !option.efforts.includes(effort)) throw new ConfigError(`Bot「${id}」の effort の ${effort} に、${option.id} は対応していません`);
  }
}

export function optionsOf(config: Config): ModelOption[] {
  return Object.entries(config.models).flatMap(([llm, { model, options = [{ id: model, name: model, efforts: [] }] }]) =>
    options.map((spec) => ({ ...spec, llm, ...(options.length === 1 ? { key: llm, name: llm } : { key: spec.id }) })));
}

const find = (config: Config, llm: string, model: string) => optionsOf(config).find((option) => option.llm === llm && option.id === model);

/** 書いていないところを、決めてあるもので埋める。設定にないモデルなら null。対応していないエフォートは使わない。 */
export function resolve(config: Config, { llm, model, effort }: ModelPick): Resolved | null {
  const entry = Object.hasOwn(config.models, llm) ? config.models[llm]! : null;
  const option = entry && find(config, llm, model ?? entry.model);
  if (!option) return null;
  const chosen = [effort, entry.effort, option.effort].find((level) => level !== undefined && option.efforts.includes(level));
  return { llm, model: option.id, ...(chosen !== undefined && { effort: chosen }) };
}

/** Bot のいつものモデル。人も司令役も選んでいないときに使う。 */
export const usual = ({ llm, model, effort }: BotConfig): ModelPick => ({ llm, ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) });

/** モデルを選べる道具の入力に足す項目。選ぶ余地がなければ足さない。 */
export function pickInput(config: Config, otherwise: string) {
  const options = optionsOf(config);
  const efforts = EFFORTS.filter((effort) => options.some((option) => option.efforts.includes(effort)));
  return {
    ...(options.length > 1 && { model: choice(options.map(({ key }) => key) as [string, ...string[]]).optional().describe(`答えるモデル。書かなければ、${otherwise}`) }),
    ...(efforts.length > 0 && { effort: choice(efforts as [Effort, ...Effort[]]).optional().describe("どれだけ考えるか。高いほど時間と枠を多く使う。model と一緒に書く。書かなければ、そのモデルの初めの段階") }),
  };
}

/** pickInput の項目を読む。書いていなければ undefined、読めなければ理由。 */
export function readPick(config: Config, input: object): ModelPick | string | undefined {
  const { model, effort } = input as { model?: string; effort?: Effort };
  if (model === undefined) return effort === undefined ? undefined : "effort は、model と一緒に書いてください。";
  return pickByKey(config, model, effort);
}

/** 名前（key）で書いたモデルを読む。 */
export function pickByKey(config: Config, key: string, effort?: Effort): ModelPick | string {
  const option = optionsOf(config).find((candidate) => candidate.key === key);
  if (!option) return `${key} というモデルはありません。`;
  if (effort !== undefined && !option.efforts.includes(effort)) return `${key} は effort の ${effort} に対応していません。${option.efforts.length === 0 ? "書かずに呼んでください。" : `使えるのは ${option.efforts.join("、")} です。`}`;
  return { llm: option.llm, model: option.id, ...(effort !== undefined && { effort }) };
}
