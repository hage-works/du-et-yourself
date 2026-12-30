import assert from "node:assert/strict";
import { test } from "node:test";
import { Flusher, restoreIfEmpty } from "../src/flusher.ts";
import { newId } from "../src/id.ts";
import { connect, MemoryBackingStore, say, texts } from "./helpers.ts";

test("本体に届くまで列に残し、つながったら重複なく届ける", async (t) => {
  const store = await connect(t);
  const backing = new MemoryBackingStore();
  const flusher = new Flusher(store, backing);
  await say(store, "A");

  backing.failNext = "before";
  await assert.rejects(flusher.flush());
  assert.equal((await store.backlog()).count, 2);

  backing.failNext = "after";
  await assert.rejects(flusher.flush());
  assert.equal(await flusher.flush(), 2);
  assert.equal((await store.backlog()).count, 0);
  assert.deepEqual(backing.records.map((r) => `${r.table}:${r.version}`), ["threads:1", "messages:1"]);
});

test("多くの記録は、本体が受け取れる件数に分けて送る", async (t) => {
  const store = await connect(t);
  const backing = new MemoryBackingStore();
  backing.limits.maxBatch = 3;
  const thread = await say(store, "0");
  for (let i = 1; i < 7; i++) await say(store, String(i), thread);
  assert.equal(await new Flusher(store, backing).flush(), 8);
  assert.equal(backing.records.length, 8);
});

test("書き出す Pod は 1 つだけ", async (t) => {
  const store = await connect(t);
  const backing = new MemoryBackingStore();
  const first = new Flusher(store, backing, { leaseMs: 200 });
  const second = new Flusher(store, backing, { leaseMs: 200 });
  await first.flush();
  await say(store, "A");
  assert.equal(await second.flush(), 0);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(await second.flush(), 2);
});

test("空の Redis に本体から読み戻す。読み戻した記録は、もう一度は送らない", async (t) => {
  const before = await connect(t);
  const backing = new MemoryBackingStore();
  const thread = await say(before, "A");
  await say(before, "B", thread);
  await new Flusher(before, backing).flush();

  const after = await connect(t);
  assert.equal(await restoreIfEmpty(after, backing), 3);
  assert.deepEqual(await texts(after, thread, "user"), ["A", "B"]);
  assert.equal((await after.viewThreads(await after.recentThreadIds(1)))[0]?.title, "A");
  assert.equal((await after.backlog()).count, 0);
  assert.equal(await restoreIfEmpty(after, backing), 0);

  // 読み戻した後の書き込みは、前の版の続きになる。
  const claimThread = await say(after, "C", thread);
  const claim = await after.claim(newId(), 1000);
  assert.ok(claim);
  await after.finish(claim, [{ table: "threads", id: claimThread, data: (await after.get("threads", thread))! }]);
  assert.deepEqual((await after.readOutbox(10)).map((e) => `${e.record.table}:${e.record.version}`), ["messages:1", "threads:2"]);
});
