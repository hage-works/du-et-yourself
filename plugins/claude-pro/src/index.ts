import type { ModelPluginFactory } from "@du-et-yourself/core/ports";
import { known } from "@du-et-yourself/core/settings";
import { claudePro } from "./plugin.ts";
import { RedisSessionStore } from "./session-store.ts";

const factory: ModelPluginFactory = {
  name: "claude-pro",
  create(settings, { env, sessions, shared, file }) {
    known(settings, [], "claude-pro");
    return claudePro({ oauthToken: env("CLAUDE_CODE_OAUTH_TOKEN"), sessions: new RedisSessionStore(sessions), shared, file });
  },
};

export default factory;
