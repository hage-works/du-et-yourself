import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { ConfigError, parseConfig } from "../src/core/config.ts";

const example = await readFile(new URL("../../config.example.yaml", import.meta.url), "utf8");

test("見本の config.yaml を読める", () => {
  const config = parseConfig(example);
  assert.deepEqual(config.bots.map((bot) => bot.id), ["secretary", "engineer"]);
  assert.equal(config.store.plugin, "sheets");
});

for (const [name, from, to] of [
  ["知らないプラグイン", "plugin: sheets", "plugin: mysql"],
  ["書き間違えた設定", "maxRunsPerDay", "maxRunPerDay"],
  ["ないモデルを指す Bot", "llm: claude", "llm: gemini"],
  ["使えないタイムゾーン", "Asia/Tokyo", "Asia/Nowhere"],
] as const) {
  test(`${name}は、始める前に断る`, () => {
    assert.throws(() => parseConfig(example.replace(from, to)), ConfigError);
  });
}
