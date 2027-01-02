import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelView } from "@du-et-yourself/core/views";
import { labelOf, optionOf, pickModel } from "../lib/models.ts";

const option = (model: string, efforts: ("low" | "medium" | "high")[]) => ({ model, name: model.toUpperCase(), note: null, efforts, effort: efforts[0] ?? null, refused: null });
const base = { description: null, tools: [], reads: [], used: 0, limit: 1, availability: { ready: true as const }, quota: null };
const models: ModelView[] = [{ ...base, name: "cloud", options: [option("new", ["medium", "high"]), option("old", ["low", "high"])] }, { ...base, name: "home", options: [option("local", [])] }];

test("モデルを替えても、対応していればエフォートを続け、なければ初めの段階に戻す", () => {
  const before = { by: "person", llm: "cloud", model: "new", effort: "high" } as const;
  assert.deepEqual(pickModel(models, before, "cloud", "old"), { by: "person", llm: "cloud", model: "old", effort: "high" });
  assert.deepEqual(pickModel(models, { ...before, effort: "medium" }, "cloud", "old"), { by: "person", llm: "cloud", model: "old", effort: "low" });
  assert.deepEqual(pickModel(models, before, "home", "local"), { by: "person", llm: "home", model: "local" });
  assert.deepEqual(pickModel(models, { by: "ai" }, "cloud", "new"), { by: "person", llm: "cloud", model: "new", effort: "medium" });
});

test("前の版の記録には、モデルの名前がない。そのときは、その契約の初めのモデルとして見せる", () => {
  const found = optionOf(models, { by: "person", llm: "cloud" })!;
  assert.equal(labelOf(found.view, found.option), "NEW");
  const home = optionOf(models, { by: "person", llm: "home" })!;
  assert.equal(labelOf(home.view, home.option), "home");
  assert.equal(optionOf(models, { by: "person", llm: "cloud", model: "gone" }), undefined);
});
