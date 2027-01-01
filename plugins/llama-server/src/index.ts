import type { ModelPluginFactory } from "@du-et-yourself/core/ports";
import { ConfigError, known, text } from "@du-et-yourself/core/settings";
import { llamaServer } from "./plugin.ts";

const factory: ModelPluginFactory = {
  name: "llama-server",
  create(settings, { env }) {
    known(settings, ["url", "unreachable"], "llama-server");
    const url = URL.parse(text(settings.url, "llama-server の url"));
    if (!url || !/^https?:$/.test(url.protocol)) throw new ConfigError("llama-server の url に、http か https の URL を書いてください");
    return llamaServer({
      url: url.href.replace(/\/$/, ""),
      apiKey: env("LLAMA_SERVER_API_KEY"),
      ...(settings.unreachable !== undefined && { unreachable: text(settings.unreachable, "llama-server の unreachable") }),
    });
  },
};

export default factory;
