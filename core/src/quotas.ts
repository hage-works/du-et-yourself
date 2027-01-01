import { getLogger } from "@logtape/logtape";
import type { ModelPlugin } from "./ports.ts";
import type { QuotaView } from "./views.ts";

const log = getLogger(["du-et-yourself", "core", "quotas"]);

/** 枠を持つプラグインの残りを集める。1 つが失敗しても、ほかの残りは返す。plugins は設定の models の名前から引く。 */
export async function readQuotas(plugins: ReadonlyMap<string, ModelPlugin>): Promise<QuotaView[]> {
  const groups = new Map<string, { plugin: ModelPlugin; models: string[] }>();
  for (const [name, plugin] of plugins) {
    if (!plugin.quota) continue;
    const group = groups.get(plugin.name);
    if (group) group.models.push(name);
    else groups.set(plugin.name, { plugin, models: [name] });
  }
  return Promise.all([...groups.values()].map(async ({ plugin, models }) => {
    const quota = await plugin.quota!().catch((error) => {
      log.warn("枠の残りを読めませんでした", { plugin: plugin.name, error });
      return null;
    });
    return { plugin: plugin.name, models, quota };
  }));
}
