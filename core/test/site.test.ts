import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileFor, loadSite, pagePolicy } from "../src/http/site.ts";

const ID = "01928d4e-7a5b-7c3d-8e9f-0123456789ab";

test("会話の URL を、書き出した 1 つのファイルに読み替える", () => {
  assert.equal(fileFor("/"), "/index.html");
  assert.equal(fileFor(`/chat/${ID}`), "/chat.html");
  assert.equal(fileFor(`/chat/${ID}.txt`), "/chat.txt");
  assert.equal(fileFor(`/chat/${ID}/__next._tree.txt`), "/chat/__next._tree.txt");
  assert.equal(fileFor(`/channel/${ID}`), "/channel.html");
  assert.equal(fileFor("/channel/new"), "/channel/new.html");
  assert.equal(fileFor("/chat/other"), "/chat/other.html");
});

test("書き出したファイルだけを返す", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "site-"));
  t.after(() => rm(directory, { recursive: true }));
  await assert.rejects(loadSite(directory), /画面のファイルがありません/);
  await mkdir(join(directory, "_next/static"), { recursive: true });
  await writeFile(join(directory, "index.html"), "<script>1</script>");
  await writeFile(join(directory, "_next/static/a.js"), "1");
  const site = await loadSite(directory);
  const get = (path: string, headers = {}) => site(new Request(`http://localhost${path}`, { headers }), path);

  const page = get("/")!;
  assert.equal(await page.text(), "<script>1</script>");
  assert.match(page.headers.get("content-security-policy")!, /script-src 'self' 'sha256-/);
  assert.equal(get("/", { "if-none-match": page.headers.get("etag")! })!.status, 304);
  assert.match(get("/_next/static/a.js")!.headers.get("cache-control")!, /immutable/);
  assert.equal(get("/../package.json"), null);
});

test("HTML に元から書いてあるスクリプトだけを許す", () => {
  const policy = pagePolicy('<script src="/a.js"></script><script id="x">1</script>');
  assert.equal(policy.match(/sha256-/g)?.length, 1);
  assert.ok(!policy.includes("unsafe"));
});
