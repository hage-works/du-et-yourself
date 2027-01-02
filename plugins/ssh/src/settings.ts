import { ConfigError, dict, text } from "@du-et-yourself/core/settings";

export function parsePort(value: unknown = 22, name: string): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 65_535) throw new ConfigError(`${name} の port に、ポート番号を書いてください`);
  return value as number;
}

/** 作業環境に入るための設定のうち、場所のほかのもの。 */
export function parseLogin(settings: Record<string, unknown>, name: string, privateKey: string) {
  const workspace = text(settings.workspace, `${name} の workspace`);
  if (!workspace.startsWith("/")) throw new ConfigError(`${name} の workspace に、/ で始まる場所を書いてください`);
  const environment = Object.fromEntries(
    Object.entries(settings.environment === undefined ? {} : dict(settings.environment, `${name} の environment`)).map(([key, value]) => {
      if (!/^[A-Za-z_]\w*$/.test(key)) throw new ConfigError(`${name} の environment の ${key} は、環境変数の名前に使えません`);
      return [key, String(value)];
    }),
  );
  const user = text(settings.user, `${name} の user`);
  if (!/^[\w.][\w.-]*$/.test(user)) throw new ConfigError(`${name} の user が、利用者の名前になっていません`);
  return {
    user, privateKey, environment,
    hostKey: text(settings.hostKey, `${name} の hostKey`),
    workspace: workspace.replace(/\/+$/, ""),
    guide: settings.guide === undefined ? "" : text(settings.guide, `${name} の guide`).trim(),
  };
}
