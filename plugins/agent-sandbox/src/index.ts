import { KubeConfig } from "@kubernetes/client-node";
import type { ToolPluginFactory } from "@du-et-yourself/core/ports";
import { ConfigError, dict, known, text } from "@du-et-yourself/core/settings";
import { parseLogin, parsePort } from "@du-et-yourself/plugin-ssh/settings";
import { Claims } from "./claims.ts";
import { Places } from "./places.ts";
import { agentSandbox, type Kind } from "./plugin.ts";

const factory: ToolPluginFactory = {
  name: "agent-sandbox",
  create(settings, { env, shared, busy }) {
    known(settings, ["namespace", "kinds", "port", "user", "hostKey", "workspace", "environment", "scope", "guide", "max", "idleMinutes", "waitMinutes"], "agent-sandbox");
    const kinds = Object.entries(dict(settings.kinds, "agent-sandbox の kinds")).map(([name, raw]): Kind => {
      const path = `agent-sandbox の kinds.${name}`;
      const kind = dict(raw, path);
      known(kind, ["pool", "description"], path);
      if (!/^[\w-]+$/.test(name)) throw new ConfigError(`${path} の名前には、英数字と - だけを使ってください`);
      return { name, pool: text(kind.pool, `${path}.pool`), description: text(kind.description, `${path}.description`).trim() };
    });
    if (kinds.length === 0) throw new ConfigError("agent-sandbox の kinds に、作業場の種類を 1 つ以上書いてください");
    const { environment, guide, ...login } = parseLogin(settings, "agent-sandbox", env("WORKSPACE_SSH_KEY"));
    const config = new KubeConfig();
    config.loadFromDefault();
    const places = new Places(new Claims(config, text(settings.namespace, "agent-sandbox の namespace")), { shared, busy }, {
      kinds,
      port: parsePort(settings.port, "agent-sandbox"),
      max: count(settings.max, "max"),
      idleMs: count(settings.idleMinutes ?? 30, "idleMinutes") * 60_000,
      waitMs: count(settings.waitMinutes ?? 20, "waitMinutes") * 60_000,
      pollMs: 1_000,
      sweepMs: 60_000,
      maxSavedBytes: 5 * 1024 * 1024,
    });
    const secret = Object.values(environment).some((value) => value.includes("{pass}")) ? env("THREAD_PASS_SECRET") : null;
    const scope = settings.scope === undefined ? "" : text(settings.scope, "agent-sandbox の scope");
    return agentSandbox({ places, kinds, login, environment, guide, secret, scope });
  },
};

function count(value: unknown, name: string): number {
  if (!Number.isInteger(value) || (value as number) < 1) throw new ConfigError(`agent-sandbox の ${name} に、1 以上の数を書いてください`);
  return value as number;
}

export default factory;
