import type { NotifierPluginFactory } from "@du-et-yourself/core/ports";
import { ConfigError, dict, known, text } from "@du-et-yourself/core/settings";
import { slack } from "./plugin.ts";

/** 人（U、W）か、チャンネル（C、G、D）の ID。名前は後から変えられるので、受け付けない。 */
const DESTINATION = /^[UWCGD][A-Z0-9]{6,}$/;

const factory: NotifierPluginFactory = {
  name: "slack",
  create(settings, { env }) {
    known(settings, ["to"], "slack");
    const destination = (value: unknown, path: string): string => {
      const id = text(value, path);
      if (!DESTINATION.test(id)) throw new ConfigError(`${path} に、Slack のメンバー ID かチャンネル ID を書いてください`);
      return id;
    };
    const to = typeof settings.to === "string"
      ? destination(settings.to, "slack.to")
      : new Map(Object.entries(dict(settings.to, "slack.to")).map(([user, id]) => [user, destination(id, `slack.to.${user}`)]));
    return slack({ token: env("SLACK_BOT_TOKEN"), to });
  },
};

export default factory;
