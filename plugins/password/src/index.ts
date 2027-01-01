import type { AuthPluginFactory } from "@du-et-yourself/core/ports";
import { ConfigError, known } from "@du-et-yourself/core/settings";
import { passwordAuth } from "./plugin.ts";

/** 試せる回数は限っているが、短いと推測で当たりうるので、始める前に断る。 */
const MIN_LENGTH = 12;

const factory: AuthPluginFactory = {
  name: "password",
  create(settings, { env, shared }) {
    known(settings, ["sessionDays"], "auth");
    const { sessionDays = 30 } = settings;
    if (!Number.isInteger(sessionDays) || (sessionDays as number) < 1 || (sessionDays as number) > 365) {
      throw new ConfigError("auth.sessionDays に 1 から 365 の整数を書いてください");
    }
    const password = env("LOGIN_PASSWORD");
    if (password.length < MIN_LENGTH) throw new ConfigError(`LOGIN_PASSWORD は ${MIN_LENGTH} 文字以上にしてください`);
    return passwordAuth({ password, sessionSeconds: (sessionDays as number) * 86_400, shared });
  },
};

export default factory;
