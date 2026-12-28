import { parse } from "yaml";

export type BotConfig = {
  id: string;
  name: string;
  /** 使うモデルのプラグイン。models の名前で指す。 */
  llm: string;
  systemPrompt: string;
};

export type ModelConfig = {
  plugin: "claude-pro";
  model: string;
  /** 1 日に呼べる回数。全 Bot の合計。 */
  maxRunsPerDay: number;
};

export type StoreConfig =
  | { plugin: "none" }
  | { plugin: "sheets"; titlePrefix: string };

export type Config = {
  /** 1 日の区切りに使うタイムゾーン。 */
  timeZone: string;
  bots: BotConfig[];
  models: Record<string, ModelConfig>;
  store: StoreConfig;
};

export class ConfigError extends Error {}

type Dict = Record<string, unknown>;

function dict(value: unknown, path: string): Dict {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${path} は「名前: 値」の形で書いてください`);
  }
  return value as Dict;
}

function known(value: Dict, keys: string[], path: string): void {
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra) throw new ConfigError(`${path}.${extra} は知らない設定です`);
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`${path} に文字列を書いてください`);
  }
  return value;
}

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
    if (model.plugin !== "claude-pro") {
      throw new ConfigError(`${path}.plugin に使えるのは claude-pro です`);
    }
    if (!Number.isInteger(model.maxRunsPerDay) || (model.maxRunsPerDay as number) < 1) {
      throw new ConfigError(`${path}.maxRunsPerDay に 1 以上の整数を書いてください`);
    }
    models[name] = {
      plugin: model.plugin,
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
  const store = dict(raw, "store");
  if (store.plugin === "none") {
    known(store, ["plugin"], "store");
    return { plugin: "none" };
  }
  if (store.plugin === "sheets") {
    known(store, ["plugin", "titlePrefix"], "store");
    return { plugin: "sheets", titlePrefix: text(store.titlePrefix, "store.titlePrefix") };
  }
  throw new ConfigError("store.plugin に使えるのは sheets と none です");
}
