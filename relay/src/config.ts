import { parse } from "yaml";
import { ConfigError, dict, known, text } from "@du-et-yourself/core/settings";

/** 作業環境ができることの範囲。 */
export type Scope = {
  /** 読んでよいリポジトリ。「持ち主/名前」の形。 */
  read: string[];
  /** 読むことも push もしてよいリポジトリ。 */
  write: string[];
  /** HTTPS でつないでよい先の名前。* だけを書くと、どの名前へもつなげる。*.example.com は、その下の名前すべて。 */
  hosts: string[];
};
/** scopes の名前は、合言葉に入る範囲の名前。範囲を分けていなければ、空の文字の 1 つだけ。 */
export type RelayConfig = { branchPrefix: string; scopes: Record<string, Scope> };

export function parseRelayConfig(source: string): RelayConfig {
  const root = dict(parse(source), "relay");
  const split = root.scopes !== undefined;
  known(root, ["branchPrefix", ...(split ? ["scopes"] : LISTS)], "relay");
  const branchPrefix = text(root.branchPrefix, "relay.branchPrefix");
  if (!/^[\w-]+\/$/.test(branchPrefix)) throw new ConfigError("relay.branchPrefix は「duet/」のように、/ で終えてください");
  if (!split) return { branchPrefix, scopes: { "": parseScope(root, "relay") } };
  return {
    branchPrefix,
    scopes: Object.fromEntries(Object.entries(dict(root.scopes, "relay.scopes")).map(([name, raw]) => {
      const path = `relay.scopes.${name}`;
      if (!/^[\w-]+$/.test(name)) throw new ConfigError(`${path} の名前には、英数字と - だけを使ってください`);
      const scope = dict(raw, path);
      known(scope, LISTS, path);
      return [name, parseScope(scope, path)];
    })),
  };
}

const LISTS = ["read", "write", "hosts"];

function parseScope(scope: Record<string, unknown>, path: string): Scope {
  const list = (name: string, pattern: RegExp, example: string): string[] => {
    const value = scope[name] ?? [];
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && pattern.test(item))) {
      throw new ConfigError(`${path}.${name} に、${example} の形で並べてください`);
    }
    return value as string[];
  };
  return {
    read: list("read", /^[\w-]+\/[\w.-]+$/, "「持ち主/名前」"),
    write: list("write", /^[\w-]+\/[\w.-]+$/, "「持ち主/名前」"),
    hosts: list("hosts", /^(\*|(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+)$/, "「example.com」か「*.example.com」"),
  };
}
