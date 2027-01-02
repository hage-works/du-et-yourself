import type { Config } from "@du-et-yourself/core/config";
import type {
  AuthPlugin, AuthPluginFactory, BackingStore, BackingStoreFactory, ModelPlugin, ModelPluginFactory, NotifierPlugin, NotifierPluginFactory, PluginContext, ToolPlugin,
  ToolPluginFactory,
} from "@du-et-yourself/core/ports";
import { fillOptions } from "@du-et-yourself/core/options";
import { ConfigError } from "@du-et-yourself/core/settings";
import agentSandbox from "@du-et-yourself/plugin-agent-sandbox";
import claudePro from "@du-et-yourself/plugin-claude-pro";
import github from "@du-et-yourself/plugin-github";
import llamaServer from "@du-et-yourself/plugin-llama-server";
import notion from "@du-et-yourself/plugin-notion";
import password from "@du-et-yourself/plugin-password";
import search from "@du-et-yourself/plugin-search";
import sheets from "@du-et-yourself/plugin-sheets";
import slack from "@du-et-yourself/plugin-slack";
import ssh from "@du-et-yourself/plugin-ssh";

/** 使えるプラグイン。足すときは、パッケージを作ってここに並べる。どれを使うかは config.yaml で選ぶ。 */
const MODELS: ModelPluginFactory[] = [claudePro, llamaServer];
const TOOLS: ToolPluginFactory[] = [ssh, agentSandbox, github, notion, search];
const STORES: BackingStoreFactory[] = [sheets];
const AUTHS: AuthPluginFactory[] = [password];
const NOTIFIERS: NotifierPluginFactory[] = [slack];

function find<T extends { name: string }>(factories: T[], name: string, path: string, others: string[] = []): T {
  const found = factories.find((factory) => factory.name === name);
  if (found) return found;
  const names = [...factories.map((factory) => factory.name), ...others].join("、");
  throw new ConfigError(`${path} の ${name} は使えません。使えるのは ${names} です`);
}

/** 設定の models の名前から、モデルのプラグインを引けるようにする。 */
export function createModels(config: Config, context: PluginContext): Map<string, ModelPlugin> {
  const models = new Map(
    Object.entries(config.models).map(([name, { plugin, settings }]) => [name, find(MODELS, plugin, `models.${name}.plugin`).create(settings, context)]),
  );
  fillOptions(config, models);
  for (const bot of config.bots) {
    const plugin = models.get(bot.llm);
    const missing = bot.tools.find((tool) => !plugin?.tools.includes(tool));
    if (missing) throw new ConfigError(`Bot「${bot.id}」の道具 ${missing} は、モデルのプラグイン ${plugin?.name ?? bot.llm} では使えません`);
  }
  return models;
}

/** 設定の tools の名前から、道具のプラグインを引けるようにする。 */
export function createTools(config: Config, context: PluginContext): Map<string, ToolPlugin> {
  return new Map(
    Object.entries(config.tools).map(([name, { plugin, settings }]) => [name, find(TOOLS, plugin, `tools.${name}.plugin`).create(settings, context)]),
  );
}

export function createBackingStore({ store }: Config, context: PluginContext): BackingStore | null {
  if (store.plugin === "none") return null;
  return find(STORES, store.plugin, "store.plugin", ["none"]).create(store.settings, context);
}

export function createAuth({ auth }: Config, context: PluginContext): AuthPlugin | null {
  if (auth.plugin === "none") return null;
  return find(AUTHS, auth.plugin, "auth.plugin", ["none"]).create(auth.settings, context);
}

/** 利用者に知らせを届ける道。設定になければ、知らせない。 */
export function createNotifiers({ notices }: Config, context: PluginContext): NotifierPlugin[] {
  return (notices?.through ?? []).map(({ plugin, settings }, index) => find(NOTIFIERS, plugin, `notices.through[${index}].plugin`).create(settings, context));
}
