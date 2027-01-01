import type { ModelPluginFactory } from "@du-et-yourself/core/ports";
import { claudePro } from "./plugin.ts";
import { RedisSessionStore } from "./session-store.ts";

const factory: ModelPluginFactory = {
  name: "claude-pro",
  create: ({ env, sessions, shared }) =>
    claudePro({ oauthToken: env("CLAUDE_CODE_OAUTH_TOKEN"), sessions: new RedisSessionStore(sessions), shared }),
};

export default factory;
