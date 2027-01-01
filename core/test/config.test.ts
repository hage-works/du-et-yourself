import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { ConfigError } from "../src/settings.ts";

const example = await readFile(new URL("../../deploy/example/config.yaml", import.meta.url), "utf8");

test("見本の config.yaml を読める", () => {
  const config = parseConfig(example);
  assert.deepEqual(config.bots.map((bot) => bot.id), ["secretary", "engineer"]);
  assert.deepEqual(config.bots.map((bot) => bot.tools), [["web"], []]);
  assert.equal(config.store.plugin, "sheets");
  assert.deepEqual(config.auth, { plugin: "password", settings: { sessionDays: 30, users: [{ id: "alice", name: "Alice" }] } });
});

for (const [name, from, to] of [
  ["書き間違えた設定", "maxRunsPerDay", "maxRunPerDay"],
  ["ないモデルを指す Bot", "llm: claude", "llm: gemini"],
  ["知らない道具", "tools: [web]", "tools: [shell]"],
  ["書き忘れた認証", "auth:\n  plugin: password", "#"],
  ["一覧になっていない道具", "tools: [web]", "tools: web"],
] as const) {
  test(`${name}は、始める前に断る`, () => {
    assert.throws(() => parseConfig(example.replace(from, to)), ConfigError);
  });
}
