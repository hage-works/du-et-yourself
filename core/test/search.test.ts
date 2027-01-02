import assert from "node:assert/strict";
import { test } from "node:test";
import { Search, termsOf } from "../src/search.ts";

const TALKS = ["今日はカレーにする", "プリンターは、廊下の棚の 2 段目に置くことにした", "場所を変えて、図書館で読むことにした", "次の会議の場所は 3 階"];
const look = (query: string, limit = 3) => {
  const search = new Search<string>(termsOf(query), limit);
  for (const text of TALKS) search.add(text, text);
  return search.results();
};

test("発言にない言葉が混ざっていても、珍しい言葉が合うものから返す", () => {
  for (const query of ["プリンターの置き場所", "プリンタ 設置 場所 事務室", "ﾌﾟﾘﾝﾀｰ どこ"]) {
    assert.equal(look(query).items[0], TALKS[1], query);
  }
  assert.ok(look("プリンタ 設置 場所 事務室").partial);
  assert.deepEqual(look("冷蔵庫"), { items: [], partial: false });
});

test("全部の言葉が入っているものがあれば、それだけを新しい順に返す", () => {
  assert.deepEqual(look("会議 場所"), { items: [TALKS[3]], partial: false });
  const search = new Search<number>(["a"], 2);
  assert.deepEqual([1, 2].map((n) => search.add("A", n)), [false, true]);
  assert.deepEqual(search.results(), { items: [1, 2], partial: false });
});

test("似たものが多くても、覚えておく数を抑えて、一番合うものを残す", () => {
  const search = new Search<number>(["a", "b", "c"], 1);
  for (let n = 0; n < 5_000; n++) search.add(n === 10 ? "a b" : "a", n);
  assert.deepEqual(search.results(), { items: [10], partial: true });
});
