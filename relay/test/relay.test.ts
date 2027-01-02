import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer as createTcp, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { passOf } from "@du-et-yourself/core/pass";
import { ConfigError } from "@du-et-yourself/core/settings";
import { parseRelayConfig, type RelayConfig } from "../src/config.ts";
import { isPrivate } from "../src/proxy.ts";
import { createRelay } from "../src/server.ts";
import { fakeGithub, listen, TOKEN } from "./github.ts";

const ALL: RelayConfig = { branchPrefix: "duet/", scopes: { "": { read: ["octo/docs"], write: ["octo/app"], hosts: [] } } };
const [ALICE, BOB] = ["00000000-0000-7000-8000-00000000000a", "00000000-0000-7000-8000-00000000000b"] as const;

async function setup(t: TestContext, passSecret?: string, config = ALL) {
  const root = await mkdtemp(join(tmpdir(), "dey-relay-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shell = (script: string) => execFileSync("bash", ["-euc", script], { cwd: root, stdio: ["ignore", "pipe", "pipe"] }).toString();
  shell(`
    mkdir octo
    for name in app docs hidden; do git init -q --bare -b main octo/$name.git; git -C octo/$name.git config http.receivepack true; done
    git init -q -b main seed && cd seed && git config user.name a && git config user.email a@example.com
    head -c 3000000 /dev/urandom > big; git add . && git commit -qm 初め
    for name in app docs hidden; do git push -q ../octo/$name.git main; done`);
  const logs: string[] = [];
  const relay = await listen(t, createRelay(
    { upstream: await fakeGithub(t, root), token: TOKEN, config, passSecret, log: (line) => logs.push(line) },
  ));
  /** 作業環境の中と同じ設定で git を動かす。 */
  const git = (script: string) => new Promise<{ code: number; text: string }>((resolve) => {
    execFile("bash", ["-euc", script], {
      cwd: root,
      env: {
        PATH: process.env.PATH, HOME: root, GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_0: `url.${relay}/git/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/",
        GIT_CONFIG_KEY_1: "user.name", GIT_CONFIG_VALUE_1: "bot", GIT_CONFIG_KEY_2: "user.email", GIT_CONFIG_VALUE_2: "bot@example.com",
      },
    }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, text: stdout + stderr }));
  });
  return { shell, git, relay, logs };
}

test("鍵を持たない作業環境から、許したリポジトリを取り、決めた名前のブランチへ push できる", async (t) => {
  const { shell, git, logs } = await setup(t);
  const cloned = await git("git clone -q https://github.com/octo/app && git clone -q --depth 1 https://github.com/octo/docs.git");
  assert.equal(cloned.code, 0, cloned.text);
  // 1 MB を超える push は、git が先に空の push で確かめてから、分けて送る。
  const pushed = await git(`cd app && git switch -qc duet/fix && head -c 2500000 /dev/urandom > more && echo 1 > a && git add . && git commit -qm 直す && git push origin duet/fix
    git commit -q --amend -m 直した && git push -q --force origin duet/fix`);
  assert.equal(pushed.code, 0, pushed.text);
  assert.equal(shell("git -C octo/app.git log --format=%s duet/fix"), "直した\n初め\n");
  assert.ok(logs.length > 0 && !logs.join().includes(TOKEN));
});

test("main への push、タグ、ブランチの削除、ほかの名前が混ざった push は、理由を見せて断る", async (t) => {
  const { shell, git } = await setup(t);
  await git("git clone -q https://github.com/octo/app && cd app && echo 1 > a && git add . && git commit -qm 直す && git push -q origin HEAD:duet/a");
  const before = shell("git -C octo/app.git for-each-ref");
  for (const [target, reason] of [
    ["HEAD:main", /duet\/ で始まるブランチだけ/],
    ["HEAD:refs/heads/duet/b HEAD:main", /duet\/ で始まるブランチだけ/],
    ["HEAD:refs/tags/duet/v1", /duet\/ で始まるブランチだけ/],
    ["HEAD:refs/heads/duetx", /duet\/ で始まるブランチだけ/],
    ["HEAD:refs/for/duet/x", /duet\/ で始まるブランチだけ/],
    [":duet/a", /消せません/],
  ] as const) {
    const result = await git(`cd app && git push origin ${target}`);
    assert.notEqual(result.code, 0, target);
    assert.match(result.text, reason, target);
  }
  assert.equal(shell("git -C octo/app.git for-each-ref"), before);
});

test("合言葉のもとがあれば、合言葉の会話の名前が付いたブランチにだけ push できる", async (t) => {
  const { shell, git } = await setup(t, "もと");
  const [mine, other] = [ALICE, BOB];
  const as = (header: string, target: string) => git(`cd app && git -c http.extraHeader='x-duet-thread: ${header}' push origin HEAD:${target}`);
  await git("git clone -q https://github.com/octo/app && cd app && echo 1 > a && git add . && git commit -qm 直す");
  const pass = `${mine} ${passOf("もと", mine)}`;
  assert.match((await as(pass, "duet/fix")).text, /duet\/00000000000a\/ で始まるブランチだけ/);
  assert.match((await as(pass, "duet/00000000000b/fix")).text, /duet\/00000000000a\/ で始まるブランチだけ/);
  for (const wrong of [`${other} ${passOf("もと", mine)}`, `${mine} ${passOf("別", mine)}`, mine, ""]) {
    assert.match((await as(wrong, "duet/00000000000a/fix")).text, /どの会話からの push か分からない/, wrong);
  }
  const pushed = await as(pass, "duet/00000000000a/fix");
  assert.equal(pushed.code, 0, pushed.text);
  assert.equal(shell("git -C octo/app.git for-each-ref --format='%(refname:short)'"), "duet/00000000000a/fix\nmain\n");
});

test("範囲を分けると、合言葉に入った範囲のリポジトリだけを使え、ほかの範囲には書けない", async (t) => {
  const { shell, git } = await setup(t, "もと", {
    branchPrefix: "duet/",
    scopes: { open: { read: [], write: ["octo/app"], hosts: [] }, home: { read: ["octo/app"], write: ["octo/hidden"], hosts: [] } },
  });
  const as = (pass: string, command: string) => git(`git -c http.extraHeader='x-duet-thread: ${ALICE} ${pass}' ${command}`);
  const [open, home] = [passOf("もと", ALICE, "open"), passOf("もと", ALICE, "home")];
  const branch = "HEAD:duet/00000000000a/fix";

  // 非公開の範囲からは、公開のリポジトリを読めるが、書けない。
  assert.equal((await as(home, "clone -q https://github.com/octo/hidden && git -C hidden commit -q --allow-empty -m 直す")).code, 0);
  assert.equal((await as(home, "clone -q https://github.com/octo/app")).code, 0);
  assert.match((await as(home, `-C app push origin ${branch}`)).text, /403/);
  assert.match((await as(home, `-C hidden push https://github.com/octo/app ${branch}`)).text, /403/);
  assert.equal((await as(home, `-C hidden push -q origin ${branch}`)).code, 0);
  // 公開の範囲からは、非公開のリポジトリが見えない。
  assert.match((await as(open, "ls-remote https://github.com/octo/hidden")).text, /403/);
  assert.equal((await as(open, `-C app push -q origin ${branch}`)).code, 0);
  // 範囲の名前を書き換えたもの、範囲のないもの、合言葉のないものは、読むこともできない。
  for (const wrong of [open.replace("open", "home"), passOf("もと", ALICE), passOf("もと", ALICE, "none"), home.replace("home.", ""), "", "home."]) {
    assert.match((await as(wrong, "ls-remote https://github.com/octo/app")).text, /403/, wrong);
  }
  assert.match((await git("git ls-remote https://github.com/octo/app")).text, /403/);
  assert.equal(shell("git -C octo/hidden.git log --format=%s duet/00000000000a/fix"), "直す\n初め\n");
});

test("許していないリポジトリと、git 以外の要求は断る", async (t) => {
  const { git, relay } = await setup(t);
  for (const script of ["git clone https://github.com/octo/hidden", "git clone https://github.com/octo/app/../hidden"]) assert.notEqual((await git(script)).code, 0, script);
  assert.notEqual((await git("git clone -q https://github.com/octo/docs && cd docs && git push origin HEAD:duet/x")).code, 0);
  for (const path of ["/octo/app", "/git/octo/app/settings", "/git/octo/app.git/info/refs", "/git/octo/app/info/refs?service=git-upload-pack&x=1", "/git/octo/%61pp/info/refs?service=git-upload-pack"]) {
    assert.equal((await fetch(relay + path)).status, 404, path);
  }
  assert.equal((await fetch(`${relay}/healthz`)).status, 200);
});

test("読めない push は通さない", async (t) => {
  const { relay } = await setup(t);
  for (const body of ["", "zzzz", "0003", "0010push-cert x\n0000", `ffff${"x".repeat(10)}`]) {
    const response = await fetch(`${relay}/git/octo/app/git-receive-pack`, { method: "POST", body, headers: { "content-type": "application/x-git-receive-pack-request" } });
    assert.match(await response.text(), /unpack ok/);
  }
});

test("HTTPS は、許した名前の決めた番号だけに通す", async (t) => {
  const echo = createTcp((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  t.after(() => echo.close());
  const { port } = echo.address() as AddressInfo;
  const git = { upstream: "http://127.0.0.1:1", token: "x" };
  const only = (...hosts: string[]) => ({ read: [], write: [], hosts });
  const near = { port, resolve: async () => [{ address: "::ffff:0.0.0.1", family: 6 }, { address: "127.0.0.1", family: 4 }] };
  const relay = await listen(t, createRelay({ ...git, ...near, config: { branchPrefix: "duet/", scopes: { "": only("registry.example.com", "*.example.org") } } }));
  const open = (base: string, target: string, login?: string) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const socket = connect(Number(new URL(base).port), "127.0.0.1", () => socket.write(
      `CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n${login ? `proxy-authorization: Basic ${Buffer.from(login).toString("base64")}\r\n` : ""}\r\n`));
    let text = "";
    let sent = false;
    socket.on("data", (data) => {
      text += data;
      if (text.startsWith("HTTP/1.1 200") && !sent) { sent = true; socket.write("やまびこ"); }
      if (text.endsWith("やまびこ")) socket.end();
    });
    socket.on("close", () => resolve({ status: Number(text.split(" ")[1]), text }));
    socket.on("error", reject);
  });
  assert.match((await open(relay, `registry.example.com:${port}`)).text, /200[^]*やまびこ$/);
  assert.equal((await open(relay, `a.b.example.org:${port}`)).status, 200);
  for (const target of [`example.org:${port}`, `evil.com:${port}`, `registry.example.com.evil.com:${port}`, "registry.example.com:22", `127.0.0.1:${port}`]) {
    assert.equal((await open(relay, target)).status, 403, target);
  }
  // 名前の指す先が家の中なら、許した名前でも断る。
  const real = await listen(t, createRelay({ ...git, config: { branchPrefix: "duet/", scopes: { "": only("*", "localhost.localdomain") } } }));
  assert.match((await open(real, "localhost:443")).text, /502[^]*家の中/);

  // 範囲を分けると、中継の URL に書いた合言葉の範囲の先だけにつなげる。
  const split = await listen(t, createRelay({
    ...git, ...near, passSecret: "もと", config: { branchPrefix: "duet/", scopes: { open: only("registry.example.com"), home: only("a.example.org") } },
  }));
  const home = `${ALICE}:${passOf("もと", ALICE, "home")}`;
  assert.equal((await open(split, `a.example.org:${port}`, home)).status, 200);
  assert.equal((await open(split, `registry.example.com:${port}`, home)).status, 403);
  for (const wrong of [undefined, `${BOB}:${passOf("もと", ALICE, "home")}`, `${ALICE}:`]) assert.equal((await open(split, `a.example.org:${port}`, wrong)).status, 407, wrong);
});

test("設定の書き間違いは、始める前に断る", () => {
  assert.deepEqual(parseRelayConfig("write: [octo/app]\nbranchPrefix: duet/\nhosts: ['*.npmjs.org']"), { branchPrefix: "duet/", scopes: { "": { read: [], write: ["octo/app"], hosts: ["*.npmjs.org"] } } });
  assert.deepEqual(parseRelayConfig("branchPrefix: duet/\nscopes: { home: { write: [octo/app] } }"), { branchPrefix: "duet/", scopes: { home: { read: [], write: ["octo/app"], hosts: [] } } });
  for (const source of ["write: [octo]\nbranchPrefix: duet/", "write: []", "branchPrefix: main", "branchPrefix: duet/\nhosts: ['https://x.com']", "branchPrefix: duet/\ntoken: x",
    "branchPrefix: duet/\nwrite: [octo/app]\nscopes: { home: {} }", "branchPrefix: duet/\nscopes: { '': {} }", "branchPrefix: duet/\nscopes: { home: { reed: [] } }"]) {
    assert.throws(() => parseRelayConfig(source), ConfigError, source);
  }
  // 見分けるもとがなければ、範囲は分けられない。
  assert.throws(() => createRelay({ upstream: "", token: "x", config: parseRelayConfig("branchPrefix: duet/\nscopes: { home: {} }") }), /THREAD_PASS_SECRET/);
});

test("家の中とクラスタの中を指すアドレスだけを断る", () => {
  for (const address of ["10.96.0.1", "127.0.0.1", "169.254.169.254", "172.18.0.2", "192.168.1.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.1.2.3", "::ffff:c0a8:101"]) {
    assert.equal(isPrivate(address), true, address);
  }
  for (const address of ["104.16.1.34", "140.82.112.3", "172.15.0.1", "2606:4700::6810:122", "::ffff:104.16.1.34"]) assert.equal(isPrivate(address), false, address);
});
