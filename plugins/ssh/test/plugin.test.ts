import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ToolContext, ToolOutput, ToolPlugin } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import factory from "../src/index.ts";
import { desk as deskOf } from "../src/plugin.ts";
import { Remote, type RemoteOptions } from "../src/remote.ts";
import { keygen, startSshd } from "./sshd.ts";

let folder: string;
let options: RemoteOptions;
let desk: Pick<ToolPlugin, "tools">;
let stop: () => Promise<void>;

before(async () => {
  ({ folder, options, stop } = await startSshd({ GREETING: "it's $HOME" }));
  desk = deskOf(new Remote(options), "");
});

after(() => stop());

function call(name: string, input: object, threadId = "t1", signal = new AbortController().signal, plugin = desk, more: Partial<ToolContext> = {}): Promise<ToolOutput> {
  const tool = plugin.tools.find((candidate) => candidate.name === name)!;
  return tool.run(tool.input.parse(input) as never, { threadId, signal, instructions: async () => [], watch: async () => {}, files: async () => [], share: async () => null, look: () => "", ...more });
}

test("会話ごとの作業フォルダーでコマンドを動かし、終了コードと出力を返す", async () => {
  assert.deepEqual(await call("shell", { command: `printf '%s\n' "$GREETING" '日本語 "$x" \`y\`'\npwd >&2` }), {
    ok: true, text: `終了コード: 0\nit's $HOME\n日本語 "$x" \`y\`\n${folder}/work/t1`,
  });
  await call("shell", { command: "echo 1 > file" });
  assert.match((await call("shell", { command: "cat file" })).text, /\n1$/);
  assert.equal((await call("shell", { command: "cat file" }, "t2")).ok, false);
  assert.deepEqual(await call("shell", { command: "exit 3" }), { ok: false, text: "終了コード: 3" });
  const long = await call("shell", { command: "seq 1 100000" });
  assert.match(long.text, /^終了コード: 0\n1\n2\n[^]*バイトを省略[^]*\n100000$/);
  assert.ok(long.text.length < 140_000);
});

test("時間切れと停止で、コマンドと、その子を止める。終わったときに、裏で動かしたものも止める", async () => {
  const running = (name: string) => execFileSync("sh", ["-c", `pgrep -f "^sleep ${name}$" || true`]).toString().trim();
  const slow = await call("shell", { command: "echo 始め; sleep 111 & sleep 112", timeoutSeconds: 1 });
  assert.match(slow.text, /^1 秒で終わらなかった[^]*始め/);
  assert.equal(slow.ok, false);

  const abort = new AbortController();
  const stopped = call("shell", { command: "sleep 113" }, "t1", abort.signal);
  while (running(113 as never) === "") await new Promise((resolve) => setTimeout(resolve, 20));
  abort.abort();
  await assert.rejects(stopped);

  assert.equal((await call("shell", { command: "sleep 114 & echo ok" })).text, "終了コード: 0\nok");
  await new Promise((resolve) => setTimeout(resolve, 300));
  for (const name of ["111", "112", "113", "114"]) assert.equal(running(name), "", name);
});

test("ファイルを書き、読み、一部を直す", async () => {
  const content = "1 行目\n'2' \"行\" $目 \\n\n3 行目\n";
  assert.equal((await call("write_file", { path: "深い/場所/a b.txt", content })).ok, true);
  assert.equal(await readFile(join(folder, "work/t1/深い/場所/a b.txt"), "utf8"), content);
  assert.equal((await call("read_file", { path: "深い/場所/a b.txt", firstLine: 2, lines: 1 })).text, "（全 3 行のうち 2〜2 行目）\n'2' \"行\" $目 \\n\n");

  assert.equal((await call("edit_file", { path: "深い/場所/a b.txt", oldText: "$目 \\n", newText: "$& $1" })).ok, true);
  assert.equal(await readFile(join(folder, "work/t1/深い/場所/a b.txt"), "utf8"), "1 行目\n'2' \"行\" $& $1\n3 行目\n");
  assert.match((await call("edit_file", { path: "深い/場所/a b.txt", oldText: "行目", newText: "x" })).text, /2 か所に合います/);
  assert.match((await call("edit_file", { path: "深い/場所/a b.txt", oldText: "ない", newText: "x" })).text, /ファイルの中にありません/);
  assert.match((await call("edit_file", { path: "深い/場所/a b.txt", oldText: "行目", newText: "x", all: true })).text, /2 か所を置き換えました/);

  const missing = await call("read_file", { path: "ない" });
  assert.ok(!missing.ok && /No such file/.test(missing.text), missing.text);
  await call("shell", { command: "head -c 100 /dev/zero > zero" });
  assert.match((await call("read_file", { path: "." })).text, /zero/);
});

test("会話に付いたファイルを、道具を動かす前に置く。置いたものは送り直さず、上書きもしない", async () => {
  const bytes = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 31) % 256));
  let sent = 0;
  const files = async () => [
    { name: "写真 (2)'s.bin", size: bytes.length, read: async () => { sent++; return bytes; } }, { name: "消えた.txt", size: 1, read: async () => null },
  ];
  const run = (command: string) => call("shell", { command }, "t3", undefined, desk, { files });
  assert.deepEqual(await run("ls attachments"), { ok: true, text: "終了コード: 0\n写真 (2)'s.bin" });
  assert.deepEqual(await readFile(join(folder, "work/t3/attachments/写真 (2)'s.bin")), bytes);
  await run("echo 直した > attachments/写真*");
  assert.match((await run("cat attachments/写真*")).text, /\n直した$/);
  assert.equal(sent, 1);
});

test("作業環境のファイルを、中身を変えずに答えに付ける", async () => {
  const shared: [string, Buffer][] = [];
  const share = async (name: string, bytes: Uint8Array) => { shared.push([name, Buffer.from(bytes)]); return name === "断る" ? "いっぱいです。" : null; };
  const give = (input: object) => call("share_file", input, "t4", undefined, desk, { share });
  await call("shell", { command: "mkdir -p out && head -c 400000 /dev/urandom > 'out/図 1.png'" }, "t4");
  assert.deepEqual(await give({ path: "out/図 1.png" }), { ok: true, text: "図 1.png を答えに付けました。" });
  assert.equal(shared[0]![0], "図 1.png");
  assert.deepEqual(shared[0]![1], await readFile(join(folder, "work/t4/out/図 1.png")));
  assert.deepEqual(await give({ path: "out/図 1.png", name: "断る" }), { ok: false, text: "いっぱいです。" });
  assert.match((await give({ path: "out" })).text, /ファイルがありません/);
  assert.equal(shared.length, 2);
});

test("文字ではないファイルと PDF を読むと、中身を変えずにモデルに見せる。見せられなければ、理由を返す", async () => {
  const looked: [string, Buffer][] = [];
  const look = (name: string, bytes: Uint8Array) => {
    looked.push([name, Buffer.from(bytes)]);
    return name === "zero" ? "文字として読めないファイルです。" : { id: "f1", name, kind: "image" as const, type: "image/png", data: "AA==" };
  };
  const read = (path: string) => call("read_file", { path }, "t5", undefined, desk, { look });
  await call("shell", { command: "mkdir -p out && { printf '\\x89PNG\\r\\n\\x1a\\n\\0'; head -c 400000 /dev/urandom; } > 'out/図 1.png'; printf '%%PDF-1.7\\n本文' > a.pdf; head -c 100 /dev/zero > zero; printf '%%PDF は文字' > note.txt" }, "t5");
  const shown = await read("out/図 1.png");
  assert.deepEqual([shown.ok, shown.text, shown.files?.map(({ name }) => name)], [true, "out/図 1.png を、この後に見せます。", ["図 1.png"]]);
  assert.deepEqual(looked[0]![1], await readFile(join(folder, "work/t5/out/図 1.png")));
  assert.equal((await read("a.pdf")).files?.[0]?.name, "a.pdf");
  assert.deepEqual(await read("zero"), { ok: false, text: "文字として読めないファイルです。" });
  assert.match((await read("note.txt")).text, /%PDF は文字/);
  assert.equal(looked.length, 3);
});

test("違うサーバーと、眠っている相手にはつながず、理由を返す", async () => {
  keygen(join(folder, "other"));
  const other = (await readFile(join(folder, "other.pub"), "utf8")).trim();
  await assert.rejects(call("shell", { command: "ls" }, "t1", undefined, deskOf(new Remote({ ...options, hostKey: other }), "")), /作業環境につながりません.*[Hh]ost key/s);
  await assert.rejects(call("shell", { command: "ls" }, "t1", undefined, deskOf(new Remote({ ...options, locate: async () => ({ host: "127.0.0.1", port: 1 }) }), "")), /作業環境につながりません.*refused/s);
});

test("設定の書き間違いは、始める前に断る", () => {
  const context = { env: () => "key" } as never;
  const settings = { host: "workspace", user: "mdc", hostKey: "ssh-ed25519 AAAA", workspace: "/workspace" };
  assert.deepEqual(factory.create(settings, context).tools.map((tool) => tool.name), ["shell", "read_file", "write_file", "edit_file", "share_file"]);
  for (const wrong of [{ port: 0 }, { host: "-oProxyCommand=x" }, { user: "-l" }, { workspace: "work" }, { environment: { "A B": "x" } }, { key: "x" }]) {
    assert.throws(() => factory.create({ ...settings, ...wrong }, context), ConfigError, JSON.stringify(wrong));
  }
});
