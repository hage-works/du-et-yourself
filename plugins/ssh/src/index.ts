import type { ToolPluginFactory } from "@du-et-yourself/core/ports";
import { ConfigError, dict, known, text } from "@du-et-yourself/core/settings";
import { ssh } from "./plugin.ts";

const factory: ToolPluginFactory = {
  name: "ssh",
  create(settings, { env }) {
    known(settings, ["host", "port", "user", "hostKey", "workspace", "environment", "guide"], "ssh");
    const { port = 22 } = settings;
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65_535) throw new ConfigError("ssh の port に、ポート番号を書いてください");
    const workspace = text(settings.workspace, "ssh の workspace");
    if (!workspace.startsWith("/")) throw new ConfigError("ssh の workspace に、/ で始まる場所を書いてください");
    const environment = Object.fromEntries(
      Object.entries(settings.environment === undefined ? {} : dict(settings.environment, "ssh の environment")).map(([name, value]) => {
        if (!/^[A-Za-z_]\w*$/.test(name)) throw new ConfigError(`ssh の environment の ${name} は、環境変数の名前に使えません`);
        return [name, String(value)];
      }),
    );
    const host = text(settings.host, "ssh の host");
    const user = text(settings.user, "ssh の user");
    // - で始まる値は、ssh が指定として読んでしまう。
    if (!/^[\w.:][\w.:-]*$/.test(host)) throw new ConfigError("ssh の host が、機械の名前になっていません");
    if (!/^[\w.][\w.-]*$/.test(user)) throw new ConfigError("ssh の user が、利用者の名前になっていません");
    return ssh({
      host,
      port: port as number,
      user,
      hostKey: text(settings.hostKey, "ssh の hostKey"),
      privateKey: env("WORKSPACE_SSH_KEY"),
      workspace: workspace.replace(/\/+$/, ""),
      environment,
      ...(settings.guide !== undefined && { guide: text(settings.guide, "ssh の guide") }),
    });
  },
};

export default factory;
