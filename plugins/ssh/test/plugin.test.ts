import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ToolOutput, ToolPlugin } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import factory from "../src/index.ts";
import { ssh, type SshOptions } from "../src/plugin.ts";

/** 本物の sshd を、自分の権限で、空いているポートに立てる。 */
let folder: string;
let server: ReturnType<typeof spawn>;
let options: SshOptions;
let desk: ToolPlugin;

const keygen = (file: string) => execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", file]);

before(async () => {
  folder = await mkdtemp(join(tmpdir(), "dey-sshd-"));
  const at = (name: string) => join(folder, name);
  keygen(at("host"));
  keygen(at("user"));
  await writeFile(at("authorized"), await readFile(at("user.pub")));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await writeFile(at("config"), [
    "ListenAddress 127.0.0.1", `Port ${port}`, `HostKey ${at("host")}`, `AuthorizedKeysFile ${at("authorized")}`, `PidFile ${at("pid")}`,
    "StrictModes no", "PasswordAuthentication no", "UsePAM no",
  ].join("\n"));
  const sshd = execFileSync("sh", ["-c", "PATH=$PATH:/usr/sbin command -v sshd"]).toString().trim();
  server = spawn(sshd, ["-D", "-e", "-f", at("config")]);
  await new Promise<void>((resolve, reject) => {
    let log = "";
    server.stderr!.on("data", (data) => { log += data; if (/listening/.test(log)) resolve(); });
    server.on("exit", () => reject(new Error(log)));
  });
  options = {
    host: "127.0.0.1", port, user: userInfo().username, hostKey: (await readFile(at("host.pub"), "utf8")).trim(),
    privateKey: await readFile(at("user"), "utf8"), workspace: at("work"), environment: { GREETING: "it's $HOME" },
  };
  desk = ssh(options);
});

after(async () => {
  server.kill();
  // 使い回すために残した接続が切れるのを待たない。
  server.stderr!.destroy();
  await rm(folder, { recursive: true, force: true });
});

function call(name: string, input: object, threadId = "t1", signal = new AbortController().signal, plugin = desk): Promise<ToolOutput> {
  const tool = plugin.tools.find((candidate) => candidate.name === name)!;
  return tool.run(tool.input.parse(input) as never, { threadId, signal });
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
  assert.match((await call("read_file", { path: "zero" })).text, /文字のファイルではありません/);
  assert.match((await call("read_file", { path: "." })).text, /zero/);
});

test("違うサーバーと、眠っている相手にはつながず、理由を返す", async () => {
  keygen(join(folder, "other"));
  const other = (await readFile(join(folder, "other.pub"), "utf8")).trim();
  await assert.rejects(call("shell", { command: "ls" }, "t1", undefined, ssh({ ...options, hostKey: other })), /作業環境につながりません.*[Hh]ost key/s);
  await assert.rejects(call("shell", { command: "ls" }, "t1", undefined, ssh({ ...options, port: 1 })), /作業環境につながりません.*refused/s);
});

test("設定の書き間違いは、始める前に断る", () => {
  const context = { env: () => "key" } as never;
  const settings = { host: "workspace", user: "mdc", hostKey: "ssh-ed25519 AAAA", workspace: "/workspace" };
  assert.deepEqual(factory.create(settings, context).tools.map((tool) => tool.name), ["shell", "read_file", "write_file", "edit_file"]);
  for (const wrong of [{ port: 0 }, { host: "-oProxyCommand=x" }, { user: "-l" }, { workspace: "work" }, { environment: { "A B": "x" } }, { key: "x" }]) {
    assert.throws(() => factory.create({ ...settings, ...wrong }, context), ConfigError, JSON.stringify(wrong));
  }
});
