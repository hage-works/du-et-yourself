import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { connect, createServer as createTcp, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ConfigError } from "@du-et-yourself/core/settings";
import { parseRelayConfig } from "../src/config.ts";
import { createRelay } from "../src/server.ts";

const TOKEN = "secret";

/** git に付いてくる本物のサーバーを、GitHub の代わりにする。鍵のない要求は断る。 */
async function fakeGithub(t: TestContext, root: string): Promise<string> {
  const server = createServer((request, response) => {
    if (request.headers.authorization !== `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`) return response.writeHead(401).end();
    const url = new URL(request.url!, "http://x");
    const backend = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "bot", REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: request.headers["content-type"] ?? "",
        GIT_PROTOCOL: (request.headers["git-protocol"] as string) ?? "", HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
      },
    });
    request.pipe(backend.stdin);
    const chunks: Buffer[] = [];
    backend.stdout.on("data", (chunk) => chunks.push(chunk));
    backend.on("close", () => {
      const output = Buffer.concat(chunks);
      const end = output.indexOf("\r\n\r\n");
      const headers = Object.fromEntries(output.subarray(0, end).toString().split("\r\n").map((line) => line.split(": ") as [string, string]));
      response.writeHead(Number(headers.Status?.slice(0, 3) ?? 200), headers).end(output.subarray(end + 4));
    });
  });
  return listen(t, server);
}

async function listen(t: TestContext, server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function setup(t: TestContext) {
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
    { upstream: await fakeGithub(t, root), token: TOKEN, read: ["octo/docs"], write: ["octo/app"], branchPrefix: "duet/" }, { hosts: [], log: (line) => logs.push(line) },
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
  const git = { upstream: "http://127.0.0.1:1", token: "x", read: [], write: [], branchPrefix: "duet/" };
  const relay = await listen(t, createRelay(git, { hosts: ["registry.example.com", "*.example.org"], port, resolve: async () => "127.0.0.1" }));
  const open = (base: string, target: string) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const socket = connect(Number(new URL(base).port), "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n`));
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
  const real = await listen(t, createRelay(git, { hosts: ["*", "localhost.localdomain"] }));
  assert.match((await open(real, "localhost:443")).text, /502[^]*家の中/);
});

test("設定の書き間違いは、始める前に断る", () => {
  assert.deepEqual(parseRelayConfig("write: [octo/app]\nbranchPrefix: duet/\nhosts: ['*.npmjs.org']"), { read: [], write: ["octo/app"], branchPrefix: "duet/", hosts: ["*.npmjs.org"] });
  for (const source of ["write: [octo]\nbranchPrefix: duet/", "write: []", "branchPrefix: main", "branchPrefix: duet/\nhosts: ['https://x.com']", "branchPrefix: duet/\ntoken: x"]) {
    assert.throws(() => parseRelayConfig(source), ConfigError, source);
  }
});
