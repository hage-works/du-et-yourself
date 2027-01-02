import type { ToolPluginFactory } from "@du-et-yourself/core/ports";
import { ConfigError, known, text } from "@du-et-yourself/core/settings";
import { desk } from "./plugin.ts";
import { Remote } from "./remote.ts";
import { parseLogin, parsePort } from "./settings.ts";

const KEEP = "- 作業フォルダーの中身は次の指示でも残っているが、機械が作り直されると消える。残したい変更は push する。";

const factory: ToolPluginFactory = {
  name: "ssh",
  create(settings, { env }) {
    known(settings, ["host", "port", "user", "hostKey", "workspace", "environment", "guide"], "ssh");
    const host = text(settings.host, "ssh の host");
    // - で始まる値は、ssh が指定として読んでしまう。
    if (!/^[\w.:][\w.:-]*$/.test(host)) throw new ConfigError("ssh の host が、機械の名前になっていません");
    const place = { host, port: parsePort(settings.port, "ssh") };
    const { environment, guide, ...login } = parseLogin(settings, "ssh", env("WORKSPACE_SSH_KEY"));
    const remote = new Remote({ ...login, locate: async () => place, environment: () => environment });
    return { name: "ssh", placesFiles: true, ...desk(remote, `${KEEP}\n${guide}`) };
  },
};

export default factory;
