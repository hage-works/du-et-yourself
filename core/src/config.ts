import { parse } from "yaml";
import { TOOLS, type Tool } from "./ports.ts";
import { ConfigError, dict, known, text, type Dict } from "./settings.ts";

export type BotConfig = {
  id: string;
  name: string;
  /** 使うモデルのプラグイン。models の名前で指す。 */
  llm: string;
  systemPrompt: string;
  /** 持たせる道具。書かなければ会話だけをする。 */
  tools: Tool[];
};

export type ModelConfig = {
  /** プラグインの名前。 */
  plugin: string;
  model: string;
  /** 1 日に呼べる回数。全 Bot の合計。 */
  maxRunsPerDay: number;
  /** 向き不向き。モデルを選ぶ人と AI に見せる。 */
  description?: string;
  /** プラグインに渡す設定。中身はプラグインが確かめる。 */
  settings: Dict;
};

export type PluginChoice = {
  /** プラグインの名前。使わないなら none。 */
  plugin: string;
  /** プラグインに渡す設定。中身はプラグインが確かめる。 */
  settings: Dict;
};

export type Config = {
  bots: BotConfig[];
  models: Record<string, ModelConfig>;
  /** 本体。 */
  store: PluginChoice;
  /** 画面と /api を開く人の確かめ方。書き忘れて開けたままにしないよう、none も明示して書かせる。 */
  auth: PluginChoice;
};

export function parseConfig(source: string): Config {
  const root = dict(parse(source), "config");
  known(root, ["bots", "models", "store", "auth"], "config");

  const models: Record<string, ModelConfig> = {};
  for (const [name, raw] of Object.entries(dict(root.models, "models"))) {
    const path = `models.${name}`;
    const { plugin, model, maxRunsPerDay, description, ...settings } = dict(raw, path);
    if (!Number.isInteger(maxRunsPerDay) || (maxRunsPerDay as number) < 1) {
      throw new ConfigError(`${path}.maxRunsPerDay に 1 以上の整数を書いてください`);
    }
    models[name] = {
      plugin: text(plugin, `${path}.plugin`),
      model: text(model, `${path}.model`),
      maxRunsPerDay: maxRunsPerDay as number,
      ...(description !== undefined && { description: text(description, `${path}.description`) }),
      settings,
    };
  }

  if (!Array.isArray(root.bots) || root.bots.length === 0) {
    throw new ConfigError("bots に 1 つ以上の Bot を書いてください");
  }
  const bots = root.bots.map((raw, index): BotConfig => {
    const path = `bots[${index}]`;
    const bot = dict(raw, path);
    known(bot, ["id", "name", "llm", "systemPrompt", "tools"], path);
    const llm = text(bot.llm, `${path}.llm`);
    if (!Object.hasOwn(models, llm)) throw new ConfigError(`${path}.llm の ${llm} が models にありません`);
    return {
      id: text(bot.id, `${path}.id`),
      name: text(bot.name, `${path}.name`),
      llm,
      systemPrompt: text(bot.systemPrompt, `${path}.systemPrompt`),
      tools: parseTools(bot.tools, `${path}.tools`),
    };
  });
  if (new Set(bots.map((bot) => bot.id)).size !== bots.length) {
    throw new ConfigError("bots の id が重複しています");
  }

  return { bots, models, store: parseChoice(root.store, "store"), auth: parseChoice(root.auth, "auth") };
}

function parseTools(raw: unknown, path: string): Tool[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new ConfigError(`${path} は [${TOOLS.join(", ")}] の形で書いてください`);
  return raw.map((name) => {
    const tool = TOOLS.find((candidate) => candidate === name);
    if (!tool) throw new ConfigError(`${path} の ${String(name)} は使えません。使えるのは ${TOOLS.join("、")} です`);
    return tool;
  });
}

function parseChoice(raw: unknown, path: string): PluginChoice {
  const { plugin, ...settings } = dict(raw, path);
  return { plugin: text(plugin, `${path}.plugin`), settings };
}
