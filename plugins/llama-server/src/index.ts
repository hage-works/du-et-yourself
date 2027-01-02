import type { ModelPluginFactory } from "@du-et-yourself/core/ports";
import { ConfigError, known, text } from "@du-et-yourself/core/settings";
import { llamaServer } from "./plugin.ts";

const factory: ModelPluginFactory = {
  name: "llama-server",
  create(settings, { env, sessions, shared, file }) {
    known(settings, ["url", "unreachable", "contextTokens", "instructions"], "llama-server");
    const url = URL.parse(text(settings.url, "llama-server の url"));
    if (!url || !/^https?:$/.test(url.protocol)) throw new ConfigError("llama-server の url に、http か https の URL を書いてください");
    const { contextTokens } = settings;
    if (contextTokens !== undefined && !(Number.isInteger(contextTokens) && (contextTokens as number) >= 32_768)) {
      throw new ConfigError("llama-server の contextTokens に、32768 以上の整数を書いてください");
    }
    return llamaServer({
      url: url.href.replace(/\/$/, ""),
      apiKey: env("LLAMA_SERVER_API_KEY"),
      sessions,
      shared,
      file,
      ...(contextTokens !== undefined && { contextTokens: contextTokens as number }),
      ...(settings.unreachable !== undefined && { unreachable: text(settings.unreachable, "llama-server の unreachable") }),
      ...(settings.instructions !== undefined && { instructions: text(settings.instructions, "llama-server の instructions") }),
    });
  },
};

export default factory;
