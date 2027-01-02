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

test("道具の設定を読み、Bot には名前を書いた分だけを持たせる", () => {
  const tools = "tools:\n  desk: { plugin: ssh, host: a, approval: { shell: ask, edit_file: off } }\n  hub: { plugin: github }\n";
  const source = `${tools}${example.replace("tools: [web]", "tools: [web, hub]\n    maxSteps: 7\n    area: 家")}`;
  const config = parseConfig(source);
  assert.deepEqual(config.tools.desk, { plugin: "ssh", approval: { shell: "ask", edit_file: "off" }, settings: { host: "a" } });
  assert.deepEqual(config.bots.map(({ tools, toolsets, maxSteps, area }) => [tools, toolsets, maxSteps, area]), [[["web"], ["hub"], 7, "家"], [[], [], 80, undefined]]);
  for (const [from, to] of [["web, hub", "web, none"], ["shell: ask", "shell: yes"], ["hub: {", "web: {"], ["maxSteps: 7", "maxSteps: 0"], ["area: 家", "area: 3"]] as const) {
    assert.throws(() => parseConfig(source.replace(from, to)), ConfigError, to);
  }
});

test("見本の、注釈にしてある道具の設定も読める", () => {
  const [before, rest] = example.split("# tools:\n") as [string, string];
  const config = parseConfig(`${before}tools:\n${rest.replaceAll(/^# {3}/gm, "  ").replace("tools: [web]", "tools: [web, workspace, github]")}`);
  assert.deepEqual(Object.keys(config.tools), ["workspace", "github"]);
  assert.equal(config.tools.workspace?.settings.port, 2222);
});

test("ファイルの上限は、書いた分だけ変わる。置き場所より大きな 1 つは断る", () => {
  const { files } = parseConfig(`${example}\nfiles: { maxFileMB: 20 }\n`);
  assert.deepEqual(files, { maxFileBytes: 20 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024, keepDays: 30 });
  assert.throws(() => parseConfig(`${example}\nfiles: { maxFileMB: 200 }\n`), ConfigError);
  assert.throws(() => parseConfig(`${example}\nfiles: { days: 3 }\n`), ConfigError);
});
