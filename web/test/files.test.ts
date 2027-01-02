import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileRef } from "@du-et-yourself/core/records";
import type { ModelView } from "@du-et-yourself/core/views";
import { fitted, needsView, pastedName, warningsOf } from "../lib/files.ts";

test("大きい画像と、読めるモデルの少ない形の画像だけを、縮めるか別の形にする", () => {
  assert.equal(needsView("image/png", 300_000, 1_280, 860), false);
  assert.equal(needsView("image/jpeg", 300_000, 4_032, 3_024), true);
  assert.equal(needsView("image/png", 5_000_000, 1_280, 860), true);
  assert.equal(needsView("image/heic", 300_000, 1_280, 860), true);
  assert.deepEqual(fitted(4_032, 3_024), { width: 2_576, height: 1_932 });
  assert.deepEqual(fitted(800, 600), { width: 800, height: 600 });
  assert.deepEqual(fitted(9_000, 1), { width: 2_576, height: 1 });
});

test("貼り付けた画像には、呼び分けられる名前を付ける。名前のあるファイルは変えない", () => {
  const at = new Date(2027, 0, 2, 9, 5, 7);
  assert.equal(pastedName("image.png", at), "貼り付けた画像 090507.png");
  assert.equal(pastedName("在庫.png", at), "在庫.png");
});

test("選んだモデルと Bot が開けないものだけを、送る前に伝える", () => {
  const base = { options: [], description: null, tools: [], used: 0, limit: 1, availability: { ready: true as const }, quota: null };
  const models: ModelView[] = [{ ...base, name: "claude", reads: ["image", "pdf"] }, { ...base, name: "home", reads: [] }];
  const file = (kind: FileRef["kind"], name: string): FileRef => ({ id: name, name, kind, size: 1 });
  const files = [file("image", "図.png"), file("text", "表.csv"), file("other", "資料.xlsx")];
  const home = { bot: "秘書", placesFiles: false, choice: { by: "person" as const, llm: "home" }, models };
  const warnings = warningsOf(files, home);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0]!, /画像を見られないので、「図\.png」は伝わりません。claude を選ぶと見られます/);
  assert.match(warnings[1]!, /「資料\.xlsx」は、「秘書」には開けない/);
  assert.deepEqual(warningsOf(files.slice(0, 2), { ...home, choice: { by: "person", llm: "claude" } }), []);
  assert.deepEqual(warningsOf(files.slice(0, 2), { ...home, choice: { by: "ai" } }), []);
  assert.match(warningsOf(files, { ...home, placesFiles: true }).join(), /作業環境の道具で開ける分/);
});
