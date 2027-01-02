import type { ToolPluginFactory } from "@du-et-yourself/core/ports";
import { ConfigError, known, text } from "@du-et-yourself/core/settings";
import { idOf } from "./client.ts";
import { notion } from "./plugin.ts";

const factory: ToolPluginFactory = {
  name: "notion",
  create(settings, { env }) {
    known(settings, ["dataSource", "guide"], "notion");
    const dataSource = idOf(text(settings.dataSource, "notion の dataSource"));
    if (!dataSource) throw new ConfigError("notion の dataSource に、新しいページを作るデータソースの ID を書いてください");
    return notion({ token: env("NOTION_TOKEN"), dataSource, ...(settings.guide !== undefined && { guide: text(settings.guide, "notion の guide").trim() }) });
  },
};

export default factory;
