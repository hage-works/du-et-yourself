import assert from "node:assert/strict";
import { test } from "node:test";
import { object } from "zod";
import { parseConfig } from "../src/config.ts";
import { fillOptions, optionsOf, pickInput, readPick, resolve } from "../src/options.ts";
import type { ModelSpec } from "../src/ports.ts";
import { ConfigError } from "../src/settings.ts";

const SPECS: ModelSpec[] = [
  { id: "new", name: "新しい版", efforts: ["low", "medium", "high"], effort: "medium" },
  { id: "old", name: "前の版", efforts: ["low", "high"], effort: "high" },
  { id: "paid", name: "別料金", efforts: ["low"], effort: "low", byName: true },
];
const load = (cloud = "", bot = "") => {
  const config = parseConfig(`
models:
  cloud: { plugin: a, model: new, maxRunsPerDay: 5${cloud} }
  home: { plugin: b, model: local, maxRunsPerDay: 5 }
bots: [{ id: x, name: x, llm: cloud, systemPrompt: x${bot} }]
store: { plugin: none }
auth: { plugin: none }`);
  fillOptions(config, new Map([["cloud", { models: SPECS }], ["home", {}]]));
  return config;
};

test("プラグインが知っているモデルを並べる。別料金のものは、設定に名前を書いたときだけ", () => {
  assert.deepEqual(optionsOf(load()).map(({ key, name }) => [key, name]), [["new", "新しい版"], ["old", "前の版"], ["home", "home"]]);
  assert.deepEqual(optionsOf(load(", choices: [paid, next]")).map(({ key, efforts }) => [key, efforts.length]), [["new", 3], ["paid", 1], ["next", 0], ["home", 0]]);
});

test("書いていないところは、設定、モデルの初めの段階の順に埋め、対応していない段階は使わない", () => {
  const config = load(", effort: medium", ", model: old");
  assert.deepEqual(resolve(config, { llm: "cloud" }), { llm: "cloud", model: "new", effort: "medium" });
  assert.deepEqual(resolve(config, { llm: "cloud", model: "old" }), { llm: "cloud", model: "old", effort: "high" });
  assert.deepEqual(resolve(config, { llm: "cloud", model: "new", effort: "low" }), { llm: "cloud", model: "new", effort: "low" });
  assert.deepEqual(resolve(config, { llm: "home", effort: "high" }), { llm: "home", model: "local" });
  for (const pick of [{ llm: "toString" }, { llm: "cloud", model: "paid" }]) assert.equal(resolve(config, pick), null);
});

test("設定の書き間違いは、始める前に断る", () => {
  for (const [cloud, bot] of [[", effort: max", ""], [", effort: 3", ""], [", choices: new", ""], ["", ", model: paid"], ["", ", model: old, effort: medium"]]) {
    assert.throws(() => load(cloud, bot), ConfigError, `${cloud}${bot}`);
  }
});

test("道具では、全部のモデルを 1 つの名前で選べ、対応していないエフォートは理由を返す", () => {
  const config = load();
  const read = (input: object) => readPick(config, object(pickInput(config, "いつもの")).parse(input));
  assert.equal(read({}), undefined);
  assert.deepEqual(read({ model: "old", effort: "high" }), { llm: "cloud", model: "old", effort: "high" });
  assert.deepEqual(read({ model: "home" }), { llm: "home", model: "local" });
  assert.match(String(read({ model: "old", effort: "medium" })), /使えるのは low、high/);
  assert.match(String(read({ model: "home", effort: "low" })), /書かずに呼んで/);
  assert.match(String(read({ effort: "low" })), /model と一緒に/);
  assert.throws(() => read({ model: "paid" }));
});
