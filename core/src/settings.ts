/** 設定ファイルの値を確かめる。プラグインも、自分の設定を読むときに使う。 */

export class ConfigError extends Error {}

export type Dict = Record<string, unknown>;

export function dict(value: unknown, path: string): Dict {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${path} は「名前: 値」の形で書いてください`);
  }
  return value as Dict;
}

export function known(value: Dict, keys: string[], path: string): void {
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra) throw new ConfigError(`${path}.${extra} は知らない設定です`);
}

export function text(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`${path} に文字列を書いてください`);
  }
  return value;
}
