import type { AuthPluginFactory } from "@du-et-yourself/core/ports";
import { ConfigError, dict, known, text } from "@du-et-yourself/core/settings";
import { passwordAuth, type Account } from "./plugin.ts";

/** 試せる回数は限っているが、短いと推測で当たりうるので、始める前に断る。 */
const MIN_LENGTH = 12;

const factory: AuthPluginFactory = {
  name: "password",
  create(settings, { env, shared }) {
    known(settings, ["sessionDays", "users"], "auth");
    const { sessionDays = 30 } = settings;
    if (!Number.isInteger(sessionDays) || (sessionDays as number) < 1 || (sessionDays as number) > 365) {
      throw new ConfigError("auth.sessionDays に 1 から 365 の整数を書いてください");
    }
    return passwordAuth({ accounts: parseUsers(settings.users, env), sessionSeconds: (sessionDays as number) * 86_400, shared });
  },
};

/** 名前は config.yaml に、パスワードは利用者ごとの環境変数に置く。 */
function parseUsers(raw: unknown, env: (name: string) => string): Account[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ConfigError("auth.users に 1 人以上の利用者を書いてください");
  const accounts = raw.map((item, index): Account => {
    const path = `auth.users[${index}]`;
    const user = dict(item, path);
    known(user, ["id", "name"], path);
    const id = text(user.id, `${path}.id`);
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(id)) {
      throw new ConfigError(`${path}.id は、英小文字で始まる 32 文字までの英小文字、数字、_ にしてください`);
    }
    const variable = `LOGIN_PASSWORD_${id.toUpperCase()}`;
    const password = env(variable);
    if (password.length < MIN_LENGTH) throw new ConfigError(`${variable} は ${MIN_LENGTH} 文字以上にしてください`);
    return { user: { id, name: user.name === undefined ? id : text(user.name, `${path}.name`) }, password };
  });
  if (new Set(accounts.map(({ user }) => user.id)).size !== accounts.length) throw new ConfigError("auth.users の id が重複しています");
  return accounts;
}

export default factory;
