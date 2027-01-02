import type { ToolPluginFactory } from "@du-et-yourself/core/ports";
import { known } from "@du-et-yourself/core/settings";
import { tavily } from "./plugin.ts";

const factory: ToolPluginFactory = {
  name: "tavily",
  create(settings, { env, shared }) {
    known(settings, [], "tavily");
    return tavily({ apiKey: env("TAVILY_API_KEY"), shared });
  },
};

export default factory;
