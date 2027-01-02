import { parse } from "yaml";
import { ConfigError, dict, known, text } from "@du-et-yourself/core/settings";

export type RelayConfig = { read: string[]; write: string[]; branchPrefix: string; hosts: string[] };

export function parseRelayConfig(source: string): RelayConfig {
  const root = dict(parse(source), "relay");
  known(root, ["read", "write", "branchPrefix", "hosts"], "relay");
  const list = (name: string, pattern: RegExp, example: string): string[] => {
    const value = root[name] ?? [];
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && pattern.test(item))) {
      throw new ConfigError(`relay.${name} に、${example} の形で並べてください`);
    }
    return value as string[];
  };
  const branchPrefix = text(root.branchPrefix, "relay.branchPrefix");
  if (!/^[\w-]+\/$/.test(branchPrefix)) throw new ConfigError("relay.branchPrefix は「duet/」のように、/ で終えてください");
  return {
    read: list("read", /^[\w-]+\/[\w.-]+$/, "「持ち主/名前」"),
    write: list("write", /^[\w-]+\/[\w.-]+$/, "「持ち主/名前」"),
    branchPrefix,
    hosts: list("hosts", /^(\*|(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+)$/, "「example.com」か「*.example.com」"),
  };
}
