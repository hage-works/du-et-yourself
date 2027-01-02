import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "@du-et-yourself/core/config";
import type { PluginContext, ToolPlugin } from "@du-et-yourself/core/ports";
import { github } from "@du-et-yourself/plugin-github/plugin";
import agentSandbox from "@du-et-yourself/plugin-agent-sandbox";
import { startCluster } from "@du-et-yourself/plugin-agent-sandbox/testing";
import ssh from "@du-et-yourself/plugin-ssh";
import { startSshd } from "@du-et-yourself/plugin-ssh/testing";
import { createRelay } from "@du-et-yourself/relay/server";
import { fakeGithub, listen, TOKEN, type Cleanup } from "@du-et-yourself/relay/testing";

const ISSUE = { number: 3, title: "引き算の関数がほしい", state: "open", body: "`sub.mjs` を作り、2 つの数の差を返す関数 `sub` を export してほしい。", user: { login: "alice" } };

/**
 * 本番と同じつなぎ方を、この機械の中に作る。borrowed にすると、作業環境を、会話ごとに Kubernetes（の代わり）から借りる。
 * 作業環境（本物の sshd）→ 中継 → GitHub の代わり（本物の git のサーバーと、PR を受け付けるだけの API）。
 */
export async function startHome(t: Cleanup, { borrowed = false, shared, busy }: { borrowed?: boolean } & Partial<Pick<PluginContext, "shared" | "busy">> = {}) {
  const root = await mkdtemp(join(tmpdir(), "dey-github-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shell = (script: string) => execFileSync("bash", ["-euc", script], { cwd: root }).toString();
  shell(`
    git init -q --bare -b main octo/app.git && git -C octo/app.git config http.receivepack true
    git init -q -b main seed && cd seed && git config user.name Alice && git config user.email alice@example.com
    printf 'export const add = (a, b) => a - b;\\n' > add.mjs
    printf 'import assert from "node:assert";\\nimport { test } from "node:test";\\nimport { add } from "./add.mjs";\\n\\ntest("足す", () => assert.equal(add(1, 2), 3));\\n' > add.test.mjs
    printf '# app\\n\\n\`node --test\` で確かめる。\\n' > README.md
    git add . && git commit -qm 初め && git push -q ../octo/app.git main`);

  const pulls: { number: number; title: string; body: string; head: string; base: string; html_url: string }[] = [];
  const api = createServer();
  api.on("request", async (request, response) => {
    const body = (await request.toArray()).join("");
    const url = new URL(request.url!, "http://x");
    const send = (status: number, value: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "Bad credentials" });
    if (url.pathname === "/repos/octo/app/issues/3") return send(200, ISSUE);
    if (url.pathname === "/repos/octo/app") return send(200, { full_name: "octo/app", default_branch: "main" });
    if (url.pathname !== "/repos/octo/app/pulls") return send(404, { message: "Not Found" });
    if (request.method === "GET") return send(200, pulls.filter((pull) => `octo:${pull.head}` === url.searchParams.get("head")));
    const input = JSON.parse(body);
    const branches = shell("git -C octo/app.git for-each-ref --format='%(refname:short)'").split("\n");
    if (!branches.includes(input.head)) return send(422, { message: "Validation Failed", errors: [{ field: "head", code: "invalid" }] });
    const number = pulls.length + 1;
    const pull = { ...input, number, html_url: `https://github.com/octo/app/pull/${number}` };
    pulls.push(pull);
    send(201, pull);
  });
  const apiUrl = await listen(t, api);

  const relayUrl = await listen(t, createRelay(
    { upstream: await fakeGithub(t, root), token: TOKEN, passSecret: borrowed ? TOKEN : undefined, config: { branchPrefix: "duet/", scopes: { "": { read: [], write: ["octo/app"], hosts: [] } } } },
  ));
  const sshd = await startSshd();
  t.after(() => sshd.stop());

  const config = parseConfig(`
models:
  home: { plugin: llama-server, model: qwen, maxRunsPerDay: 100, url: "http://127.0.0.1:1" }
bots:
  - { id: engineer, name: エンジニア, llm: home, systemPrompt: あなたは利用者のエンジニアです。, tools: [desk, hub] }
tools:
  desk:
    plugin: ${borrowed ? "agent-sandbox" : "ssh"}
    ${borrowed ? "namespace: work\n    max: 2\n    kinds: { node: { pool: node, description: Node.js } }" : "host: 127.0.0.1"}
    port: ${sshd.place.port}
    user: ${sshd.options.user}
    hostKey: ${sshd.options.hostKey}
    workspace: ${sshd.options.workspace}
    environment:
      HOME: ${sshd.folder}
      GIT_CONFIG_COUNT: 4
      GIT_CONFIG_KEY_0: url.${relayUrl}/git/.insteadOf
      GIT_CONFIG_VALUE_0: https://github.com/
      GIT_CONFIG_KEY_1: user.name
      GIT_CONFIG_VALUE_1: du-et-yourself
      GIT_CONFIG_KEY_2: user.email
      GIT_CONFIG_VALUE_2: bot@example.com
      GIT_CONFIG_KEY_3: http.${relayUrl}/.extraHeader
      GIT_CONFIG_VALUE_3: "x-duet-thread: {threadId} {pass}"
    guide: GitHub のリポジトリは git clone https://github.com/持ち主/名前 で取れる。push できるのは duet/ で始まるブランチだけ。
  hub: { plugin: github, repositories: [octo/app] }
store: { plugin: none }
auth: { plugin: none }
`);
  const cluster = await startCluster(t);
  const kubeconfig = join(root, "kubeconfig");
  await writeFile(kubeconfig, JSON.stringify({
    apiVersion: "v1", kind: "Config", clusters: [{ name: "c", cluster: { server: cluster.url, "insecure-skip-tls-verify": true } }], users: [{ name: "u", user: {} }],
    contexts: [{ name: "x", context: { cluster: "c", user: "u" } }], "current-context": "x",
  }));
  process.env.KUBECONFIG = kubeconfig;
  const context = {
    shared, busy, env: (name: string) => (name === "WORKSPACE_SSH_KEY" ? sshd.options.privateKey : TOKEN),
  } as PluginContext;
  const tools = new Map<string, ToolPlugin>([
    ["desk", (borrowed ? agentSandbox : ssh).create(config.tools.desk!.settings, context)],
    ["hub", github({ token: TOKEN, repositories: ["octo/app"], api: apiUrl })],
  ]);
  return { config, tools, pulls, cluster, shell, repository: join(root, "octo/app.git"), workspace: sshd.options.workspace };
}
