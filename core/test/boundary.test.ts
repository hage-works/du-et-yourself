import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

const plugins = new URL("../../plugins/", import.meta.url);

test("中心からは、どのプラグインも読み込めない", async () => {
  const folders = await readdir(plugins);
  assert.ok(folders.length > 0);
  for (const folder of folders) {
    const { name } = JSON.parse(await readFile(new URL(`${folder}/package.json`, plugins), "utf8")) as { name: string };
    await assert.rejects(import(name), { code: "ERR_MODULE_NOT_FOUND" }, name);
  }
});
