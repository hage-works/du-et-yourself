import type { RedisStore } from "./redis/store.ts";
import type { Config } from "./config.ts";
import type { Availability, ModelPlugin, Tool } from "./ports.ts";
import { optionsOf, resolve } from "./options.ts";
import { today } from "./time.ts";
import type { ModelView } from "./views.ts";

/** 画面を開いている人の数だけ確かめに行かないように、少しの間は同じ答えを返す。 */
const CACHE_MS = 15_000;

/** モデルを選ぶための材料を集める。どれを使うかは決めない。 */
export class ModelCatalog {
  private readonly store: RedisStore;
  private readonly config: Config;
  private readonly plugins: Map<string, ModelPlugin>;
  private readonly standIns: readonly Tool[];
  private readonly checks = new Map<string, { at: number; result: Promise<Availability> }>();

  /** standIns は、提供元が備えていなくても、道具のプラグインが代わりをするもの。 */
  constructor(store: RedisStore, config: Config, plugins: Map<string, ModelPlugin>, standIns: readonly Tool[] = []) {
    this.store = store;
    this.config = config;
    this.plugins = plugins;
    this.standIns = standIns;
  }

  async list(): Promise<ModelView[]> {
    const day = today();
    return Promise.all(Object.entries(this.config.models).map(async ([name, model]): Promise<ModelView> => {
      const plugin = this.plugins.get(name);
      const [used, availability, quota, refused] = await Promise.all([
        this.store.runsOn(day, name),
        this.check(name),
        // 読めなくても、ほかの材料は見せる。読めなかったことのログは readQuotas が残す。
        plugin?.quota?.().catch(() => null) ?? null,
        plugin?.refused?.().catch(() => ({} as Record<string, string>)) ?? ({} as Record<string, string>),
      ]);
      return {
        name,
        options: optionsOf(this.config).filter(({ llm }) => llm === name).map(({ id, name: label, note, efforts }) => ({
          model: id, name: label, note: note ?? null, efforts, effort: resolve(this.config, { llm: name, model: id })?.effort ?? null, refused: refused[id] ?? null,
        })),
        description: model.description ?? null,
        tools: [...new Set([...(plugin?.tools ?? []), ...this.standIns])],
        used,
        limit: model.maxRunsPerDay,
        availability,
        quota,
      };
    }));
  }

  /** 呼んでみて使えなかったら、覚えている答えを捨てる。 */
  forget(name: string): void {
    this.checks.delete(name);
  }

  private check(name: string): Promise<Availability> {
    const plugin = this.plugins.get(name);
    if (!plugin?.check) return Promise.resolve({ ready: true });
    const cached = this.checks.get(name);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.result;
    const result = plugin.check().catch((error): Availability => ({
      ready: false, reason: `使えるかを確かめられませんでした: ${error instanceof Error ? error.message : String(error)}`,
    }));
    this.checks.set(name, { at: Date.now(), result });
    return result;
  }
}
