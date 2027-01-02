import type { ToolPluginFactory } from "@du-et-yourself/core/ports";
import { ConfigError, known } from "@du-et-yourself/core/settings";
import { github } from "./plugin.ts";

const factory: ToolPluginFactory = {
  name: "github",
  create(settings, { env }) {
    known(settings, ["repositories"], "github");
    const { repositories } = settings;
    const named = (value: unknown): value is string => typeof value === "string" && /^[\w-]+\/[\w.-]+$/.test(value) && !/\/\.+$/.test(value);
    if (!Array.isArray(repositories) || repositories.length === 0 || !repositories.every(named)) {
      throw new ConfigError("github の repositories に、「持ち主/名前」を 1 つ以上並べてください");
    }
    return github({ token: env("GITHUB_TOKEN"), repositories });
  },
};

export default factory;
