import { parse } from "yaml";
import { ConfigError, dict, known, text, type Dict } from "./settings.ts";

export type BotConfig = {
  id: string;
  name: string;
  /** 使うモデルのプラグイン。models の名前で指す。 */
  llm: string;
  systemPrompt: string;
};

export type ModelConfig = {
  /** プラグインの名前。 */
  plugin: string;
  model: string;
  /** 1 日に呼べる回数。全 Bot の合計。 */
  maxRunsPerDay: number;
};

export type StoreConfig = {
  /** プラグインの名前。本体に書き出さないなら none。 */
  plugin: string;
  /** プラグインに渡す設定。中身はプラグインが確かめる。 */
  settings: Dict;
};

export type Config = {
  /** 1 日の区切りに使うタイムゾーン。 */
  timeZone: string;
  bots: BotConfig[];
  models: Record<string, ModelConfig>;
  store: StoreConfig;
};

export function parseConfig(source: string): Config {
  const root = dict(parse(source), "config");
  known(root, ["timeZone", "bots", "models", "store"], "config");

  const timeZone = text(root.timeZone, "timeZone");
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new ConfigError(`timeZone の ${timeZone} は使えません。例: Asia/Tokyo`);
  }

  const models: Record<string, ModelConfig> = {};
  for (const [name, raw] of Object.entries(dict(root.models, "models"))) {
    const path = `models.${name}`;
    const model = dict(raw, path);
    known(model, ["plugin", "model", "maxRunsPerDay"], path);
    if (!Number.isInteger(model.maxRunsPerDay) || (model.maxRunsPerDay as number) < 1) {
      throw new ConfigError(`${path}.maxRunsPerDay に 1 以上の整数を書いてください`);
    }
    models[name] = {
      plugin: text(model.plugin, `${path}.plugin`),
      model: text(model.model, `${path}.model`),
      maxRunsPerDay: model.maxRunsPerDay as number,
    };
  }

  if (!Array.isArray(root.bots) || root.bots.length === 0) {
    throw new ConfigError("bots に 1 つ以上の Bot を書いてください");
  }
  const bots = root.bots.map((raw, index): BotConfig => {
    const path = `bots[${index}]`;
    const bot = dict(raw, path);
    known(bot, ["id", "name", "llm", "systemPrompt"], path);
    const llm = text(bot.llm, `${path}.llm`);
    if (!Object.hasOwn(models, llm)) throw new ConfigError(`${path}.llm の ${llm} が models にありません`);
    return {
      id: text(bot.id, `${path}.id`),
      name: text(bot.name, `${path}.name`),
      llm,
      systemPrompt: text(bot.systemPrompt, `${path}.systemPrompt`),
    };
  });
  if (new Set(bots.map((bot) => bot.id)).size !== bots.length) {
    throw new ConfigError("bots の id が重複しています");
  }

  return { timeZone, bots, models, store: parseStore(root.store) };
}

function parseStore(raw: unknown): StoreConfig {
  const { plugin, ...settings } = dict(raw, "store");
  return { plugin: text(plugin, "store.plugin"), settings };
}
