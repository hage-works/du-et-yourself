import type { ToolPluginFactory } from "@du-et-yourself/core/ports";
import { ConfigError, dict, known, text } from "@du-et-yourself/core/settings";
import { search } from "./plugin.ts";
import { keenable } from "./providers/keenable.ts";
import { tavily } from "./providers/tavily.ts";
import type { Provider } from "./search.ts";

/** 頼める先と、その鍵を入れる環境変数。足すときは、providers/ に作ってここに並べる。 */
const PROVIDERS: Record<string, { key: string; create(options: { apiKey: string; monthly: number }): Provider }> = {
  keenable: { key: "KEENABLE_API_KEY", create: keenable },
  tavily: { key: "TAVILY_API_KEY", create: tavily },
};

const factory: ToolPluginFactory = {
  name: "search",
  create(settings, { env, shared }) {
    known(settings, ["providers"], "search");
    if (!Array.isArray(settings.providers) || settings.providers.length === 0) throw new ConfigError("search.providers に、検索を頼む先を 1 つ以上並べてください");
    const providers = settings.providers.map((value, index) => {
      const path = `search.providers[${index}]`;
      const provider = dict(value, path);
      known(provider, ["name", "monthly"], path);
      const name = text(provider.name, `${path}.name`);
      const found = Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name] : undefined;
      if (!found) throw new ConfigError(`${path}.name の ${name} は使えません。使えるのは ${Object.keys(PROVIDERS).join("、")} です`);
      const { monthly } = provider;
      if (!Number.isInteger(monthly) || (monthly as number) < 1) throw new ConfigError(`${path}.monthly に、1 か月に頼む回数の上限を 1 以上の整数で書いてください`);
      return found.create({ apiKey: env(found.key), monthly: monthly as number });
    });
    if (new Set(providers.map(({ name }) => name)).size < providers.length) throw new ConfigError("search.providers に、同じ先を 2 度書かないでください");
    return search({ providers, shared });
  },
};

export default factory;
