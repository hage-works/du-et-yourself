import assert from "node:assert/strict";
import { test } from "node:test";
import { getLogger, withContext } from "@logtape/logtape";
import { configureLogging, hideInLogs } from "../src/logging.ts";

const log = getLogger(["du-et-yourself", "plugin", "test"]);

function capture(level = "info"): string[] {
  const lines: string[] = [];
  configureLogging(level, (line) => lines.push(line));
  return lines;
}

test("1 行に 1 つの JSON で出し、どのタスクかが付く", async () => {
  const lines = capture();
  await withContext({ taskId: "t1" }, async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    log.error("失敗\nしました", { error: new Error("理由") });
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.trimEnd().includes("\n"), false);
  const entry = JSON.parse(lines[0]!);
  assert.equal(entry.taskId, "t1");
  assert.equal(entry.level, "ERROR");
  assert.equal(entry.logger, "du-et-yourself.plugin.test");
  assert.equal(entry.error.message, "理由");
  assert.match(entry.error.stack, /logging\.test\.ts/);
});

test("時刻はコンテナのタイムゾーンで書く", (t) => {
  const before = process.env.TZ;
  t.after(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
  process.env.TZ = "Asia/Tokyo";
  const lines = capture();
  log.info("値");
  assert.match(JSON.parse(lines[0]!)["@timestamp"], /^\d{4}-\d\d-\d\dT[\d:.]+\+09:00$/);
});

test("秘密の値は伏せる", () => {
  const lines = capture();
  hideInLogs('p"ass\\word');
  hideInLogs(undefined);
  log.info("値", { a: 'x p"ass\\word x', error: new Error("Bearer ya29.a0_b-c で失敗、sk-ant-oat01-Ab_c") });
  const line = lines.join("");
  for (const secret of ["ass", "ya29", "sk-ant", "Ab_c"]) assert.equal(line.includes(secret), false, secret);
  assert.doesNotThrow(() => JSON.parse(line));
});

test("秘密鍵は、値の一部だけが混ざっても伏せる", () => {
  const lines = capture();
  const mark = (word: string) => `-----${word} PRIVATE KEY-----`;
  log.info("鍵", { key: `${mark("BEGIN")}\nabc123\n${mark("END")}\n`, after: "残る" });
  assert.equal(lines.join("").includes("abc123"), false);
  assert.equal(JSON.parse(lines[0]!).after, "残る");
});

test("LOG_LEVEL より細かいログは出さない", () => {
  const lines = capture("warning");
  log.info("出ない");
  log.warn("出る");
  assert.equal(lines.length, 1);
  assert.throws(() => capture("verbose"));
});
