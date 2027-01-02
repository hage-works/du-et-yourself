import { parse } from "yaml";
import { DEFAULT_FILE_LIMITS, type FileLimits } from "./files.ts";
import { TOOLS, type Approval, type ModelSpec, type Tool } from "./ports.ts";
import { EFFORTS, type Effort } from "./records.ts";
import { ConfigError, dict, known, text, type Dict } from "./settings.ts";

export type BotConfig = {
  id: string;
  name: string;
  /** 使うモデルのプラグイン。models の名前で指す。 */
  llm: string;
  /** いつものモデルとエフォート。なければ、models に書いたもの。 */
  model?: string;
  effort?: Effort;
  systemPrompt: string;
  /** 持たせる道具のうち、モデルの提供元が備えているもの。 */
  tools: Tool[];
  /** 持たせる道具のうち、設定の tools に書いたもの。その名前。 */
  toolsets: string[];
  /** 1 つの指示で、toolsets の道具を使える回数。 */
  maxSteps: number;
  /** 区画の名前。なければ共通。区画の中で話したことは、ほかの区画と共通の Bot には見せない。 */
  area?: string;
};

export type ToolsetConfig = {
  /** プラグインの名前。 */
  plugin: string;
  /** 道具ごとの扱い。書かなければプラグインの既定。off の道具は持たせない。 */
  approval: Record<string, Approval | "off">;
  /** プラグインに渡す設定。中身はプラグインが確かめる。 */
  settings: Dict;
};

export type ModelConfig = {
  /** プラグインの名前。 */
  plugin: string;
  /** 選ばなかったときのモデル。 */
  model: string;
  /** 選べるモデルを絞るか、プラグインが知らないモデルを足すとき。なければ、プラグインが知っているもの。 */
  choices?: string[];
  /** 選ばなかったときのエフォート。なければ、モデルごとの初めの段階。 */
  effort?: Effort;
  /** 選べるモデル。fillOptions が埋める。 */
  options?: readonly ModelSpec[];
  /** 1 日に呼べる回数。全 Bot と、choices の全部のモデルの合計。 */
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
  /** Bot に持たせる道具。bots の tools に名前を書いた Bot だけが使える。 */
  tools: Record<string, ToolsetConfig>;
  channels: {
    /** チャンネルを作るときに選ばれている、司令役と、スレッドで作業する Bot。 */
    lead: string;
    work: string;
    /** 全部の Pod で同時に進めるスレッドの数の上限。作業場の数に合わせる。なければ、Pod の数で決まる。 */
    parallel?: number;
  };
  /** 会話に付けるファイルの上限と、残す日数。 */
  files: FileLimits;
  /** 本体。 */
  store: PluginChoice;
  /** 画面を開いていない人への知らせ。url は、知らせから開く画面の場所。なければ知らせない。 */
  notices?: { url: string; through: PluginChoice[] };
  /** 画面と /api を開く人の確かめ方。書き忘れて開けたままにしないよう、none も明示して書かせる。 */
  auth: PluginChoice;
};

/**
 * reader の Bot のモデルに、source の Bot の会話の中身を見せてよいか。
 * 共通の Bot の会話はどの Bot も読める。区画の中の会話は、同じ区画の Bot だけが読める。設定から消えた Bot の会話は、区画が分からないので見せない。
 */
export function mayRead(config: Config, reader: BotConfig, source: string): boolean {
  const bot = config.bots.find(({ id }) => id === source);
  return bot !== undefined && (bot.area === undefined || bot.area === reader.area);
}

/** 直して、確かめて、送るまでの作業が終わる回数。 */
const DEFAULT_MAX_STEPS = 80;

export function parseConfig(source: string): Config {
  const root = dict(parse(source), "config");
  known(root, ["bots", "models", "tools", "channels", "files", "store", "auth", "notices"], "config");

  const models: Record<string, ModelConfig> = {};
  for (const [name, raw] of Object.entries(dict(root.models, "models"))) {
    const path = `models.${name}`;
    const { plugin, model, choices, effort, maxRunsPerDay, description, ...settings } = dict(raw, path);
    models[name] = {
      plugin: text(plugin, `${path}.plugin`),
      model: text(model, `${path}.model`),
      ...(choices !== undefined && { choices: parseChoices(choices, `${path}.choices`) }),
      ...parseEffort(effort, `${path}.effort`),
      maxRunsPerDay: positive(maxRunsPerDay, `${path}.maxRunsPerDay`),
      ...(description !== undefined && { description: text(description, `${path}.description`) }),
      settings,
    };
  }

  const tools: Record<string, ToolsetConfig> = {};
  for (const [name, raw] of Object.entries(root.tools === undefined ? {} : dict(root.tools, "tools"))) {
    const path = `tools.${name}`;
    if ((TOOLS as readonly string[]).includes(name)) throw new ConfigError(`${path} の名前は、モデルの提供元の道具と重なるので使えません`);
    const { plugin, approval, ...settings } = dict(raw, path);
    tools[name] = { plugin: text(plugin, `${path}.plugin`), approval: parseApproval(approval, `${path}.approval`), settings };
  }

  if (!Array.isArray(root.bots) || root.bots.length === 0) {
    throw new ConfigError("bots に 1 つ以上の Bot を書いてください");
  }
  const bots = root.bots.map((raw, index): BotConfig => {
    const path = `bots[${index}]`;
    const bot = dict(raw, path);
    known(bot, ["id", "name", "llm", "model", "effort", "systemPrompt", "tools", "maxSteps", "area"], path);
    const llm = text(bot.llm, `${path}.llm`);
    if (!Object.hasOwn(models, llm)) throw new ConfigError(`${path}.llm の ${llm} が models にありません`);
    return {
      id: text(bot.id, `${path}.id`),
      name: text(bot.name, `${path}.name`),
      llm,
      ...(bot.model !== undefined && { model: text(bot.model, `${path}.model`) }),
      ...parseEffort(bot.effort, `${path}.effort`),
      systemPrompt: text(bot.systemPrompt, `${path}.systemPrompt`),
      ...parseTools(bot.tools, Object.keys(tools), `${path}.tools`),
      maxSteps: bot.maxSteps === undefined ? DEFAULT_MAX_STEPS : positive(bot.maxSteps, `${path}.maxSteps`),
      ...(bot.area !== undefined && { area: text(bot.area, `${path}.area`) }),
    };
  });
  if (new Set(bots.map((bot) => bot.id)).size !== bots.length) {
    throw new ConfigError("bots の id が重複しています");
  }

  const channels = root.channels === undefined ? {} : dict(root.channels, "channels");
  known(channels, ["lead", "work", "parallel"], "channels");
  const { parallel } = channels;
  if (parallel !== undefined && !(Number.isInteger(parallel) && (parallel as number) > 0)) throw new ConfigError("channels.parallel に、1 以上の数を書いてください");
  const botFor = (role: "lead" | "work"): string => {
    const id = channels[role] === undefined ? bots[0]!.id : text(channels[role], `channels.${role}`);
    if (!bots.some((bot) => bot.id === id)) throw new ConfigError(`channels.${role} の ${id} が bots にありません`);
    return id;
  };

  return { bots, models, tools, channels: { lead: botFor("lead"), work: botFor("work"), ...(parallel !== undefined && { parallel: parallel as number }) }, files: parseFiles(root.files), store: parseChoice(root.store, "store"), auth: parseChoice(root.auth, "auth"), ...(root.notices !== undefined && { notices: parseNotices(root.notices) }) };
}

function parseTools(raw: unknown, toolsets: string[], path: string): Pick<BotConfig, "tools" | "toolsets"> {
  if (raw === undefined) return { tools: [], toolsets: [] };
  const names = [...TOOLS, ...toolsets];
  if (!Array.isArray(raw)) throw new ConfigError(`${path} は [${names.join(", ")}] の形で書いてください`);
  const unknown = raw.find((name) => !names.includes(name));
  if (unknown !== undefined) throw new ConfigError(`${path} の ${String(unknown)} は使えません。使えるのは ${names.join("、")} です`);
  return { tools: TOOLS.filter((name) => raw.includes(name)), toolsets: toolsets.filter((name) => raw.includes(name)) };
}

const MB = 1024 * 1024;

function parseFiles(raw: unknown): FileLimits {
  if (raw === undefined) return DEFAULT_FILE_LIMITS;
  const files = dict(raw, "files");
  known(files, ["maxFileMB", "maxTotalMB", "keepDays"], "files");
  const value = (key: string, usual: number) => (files[key] === undefined ? usual : positive(files[key], `files.${key}`));
  const limits = {
    maxFileBytes: value("maxFileMB", DEFAULT_FILE_LIMITS.maxFileBytes / MB) * MB,
    maxTotalBytes: value("maxTotalMB", DEFAULT_FILE_LIMITS.maxTotalBytes / MB) * MB,
    keepDays: value("keepDays", DEFAULT_FILE_LIMITS.keepDays),
  };
  if (limits.maxFileBytes > limits.maxTotalBytes) throw new ConfigError("files.maxFileMB は、files.maxTotalMB を超えられません");
  return limits;
}

function parseChoices(raw: unknown, path: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ConfigError(`${path} に、モデルの名前を並べてください`);
  return raw.map((id, index) => text(id, `${path}[${index}]`));
}

function parseEffort(raw: unknown, path: string): { effort?: Effort } {
  if (raw === undefined) return {};
  const effort = EFFORTS.find((level) => level === raw);
  if (effort === undefined) throw new ConfigError(`${path} には ${EFFORTS.join("、")} のどれかを書いてください`);
  return { effort };
}

function parseApproval(raw: unknown, path: string): ToolsetConfig["approval"] {
  if (raw === undefined) return {};
  return Object.fromEntries(Object.entries(dict(raw, path)).map(([tool, value]) => {
    // YAML の古い書き方の off は、false として読まれることがある。
    const setting = value === false ? "off" : value;
    if (setting !== "run" && setting !== "ask" && setting !== "off") throw new ConfigError(`${path}.${tool} には run、ask、off のどれかを書いてください`);
    return [tool, setting];
  }));
}

function parseNotices(raw: unknown): NonNullable<Config["notices"]> {
  const notices = dict(raw, "notices");
  known(notices, ["url", "through"], "notices");
  const url = URL.parse(text(notices.url, "notices.url"));
  if (!url || !["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash) throw new ConfigError("notices.url に、画面を開くときの場所を http://名前 の形で書いてください");
  if (!Array.isArray(notices.through) || notices.through.length === 0) throw new ConfigError("notices.through に、知らせを届けるプラグインを 1 つ以上書いてください");
  const through = notices.through.map((route, index) => parseChoice(route, `notices.through[${index}]`));
  if (new Set(through.map(({ plugin }) => plugin)).size < through.length) throw new ConfigError("notices.through に、同じプラグインが 2 つあります");
  return { url: url.origin, through };
}

function positive(value: unknown, path: string): number {
  if (!Number.isInteger(value) || (value as number) < 1) throw new ConfigError(`${path} に 1 以上の整数を書いてください`);
  return value as number;
}

function parseChoice(raw: unknown, path: string): PluginChoice {
  const { plugin, ...settings } = dict(raw, path);
  return { plugin: text(plugin, `${path}.plugin`), settings };
}
