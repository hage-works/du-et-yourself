import { boolean, enum as choice, int, object, string } from "zod";
import { defineTool, type ToolContext, type ToolOutput, type ToolPlugin } from "@du-et-yourself/core/ports";
import { watchPull } from "./watch.ts";

export type GithubOptions = {
  token: string;
  /** 読んでよく、PR を作ってよいリポジトリ。「持ち主/名前」の形。 */
  repositories: string[];
  /** テストで差し替える。 */
  api?: string;
};

const TIMEOUT_MS = 30_000;

/** 受け取る形。diff は変更の差分、raw はファイルやログの中身。 */
const ACCEPT = {
  json: "application/vnd.github+json",
  diff: "application/vnd.github.diff",
  raw: "application/vnd.github.raw+json",
} as const;

/** GitHub の API。読むことと、PR を作ることだけをする。取り込みと、リポジトリの設定の変更はできない。 */
export function github({ token, repositories, api = "https://api.github.com" }: GithubOptions): ToolPlugin {
  const allowed = new Map(repositories.map((name) => [name.toLowerCase(), name]));
  const notAllowed = (name: string) => `${name} は使えません。使えるのは ${repositories.join("、")} です。`;

  function call(path: string, signal: AbortSignal, init: { body?: object; accept?: string } = {}): Promise<Response> {
    return fetch(`${api}/${path}`, {
      method: init.body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: init.accept ?? ACCEPT.json,
        "x-github-api-version": "2022-11-28",
        "user-agent": "du-et-yourself",
        ...(init.body && { "content-type": "application/json" }),
      },
      ...(init.body && { body: JSON.stringify(init.body) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
  }

  return {
    name: "github",
    guide: `GitHub（github_read、create_pull_request、watch_pull_request）:
- 使えるリポジトリは ${repositories.join("、")}。
- 変更は、作業環境で直して確かめ、ブランチを push してから、create_pull_request で PR を作る。取り込む（マージする）のは利用者で、あなたにはできない。
- 作った PR は、自動で見張っている。CI の失敗、コンフリクト、コメントがあれば、続きが始まる。CI が終わるのを待ったり、くり返し見に行ったりしない。
- CI が失敗したら、ログで原因を確かめ、同じブランチで直して push する。テストを消したり飛ばしたりして通さない。コメントのうち、利用者にしか決められないことは、直さずに聞く。`,
    watch: async (request) => {
      const [repository, number] = request.subject.split("#");
      const name = allowed.get(repository!.toLowerCase());
      if (!name) return { cursor: "", over: notAllowed(repository!) };
      return watchPull((path) => call(path, request.signal), name, Number(number), request);
    },
    tools: [
      defineTool({
        name: "github_read",
        description: "GitHub の REST API を読む。PR、Issue、コメント、レビュー、CI の結果とログ、コミット、ファイルなど。",
        input: object({
          path: string().min(1).describe("「repos/持ち主/名前/」で始まる API のパス。? の後ろも付けられる。例: repos/octo/app/pulls?state=open"),
          format: choice(["json", "diff", "raw"]).optional().describe("diff は PR やコミットの差分、raw はファイルの中身。書かなければ json"),
        }),
        approval: "run",
        async run({ path, format = "json" }, { signal }) {
          const url = URL.parse(path.replace(/^\/+/, ""), `${api}/`);
          const [repos, owner, name] = url?.href.slice(api.length + 1).split(/[/?]/) ?? [];
          // % で書いた記号は、API の側で読み替えられるかもしれないので、リポジトリの名前までには許さない。
          if (!url?.href.startsWith(`${api}/`) || repos !== "repos" || !owner || !name) return { ok: false, text: "path は「repos/持ち主/名前/」で始めてください。" };
          if (!allowed.has(`${owner}/${name}`.toLowerCase())) return { ok: false, text: notAllowed(`${owner}/${name}`) };
          const response = await call(url.href.slice(api.length + 1), signal, { accept: ACCEPT[format] });
          const text = await response.text();
          if (!response.ok) return refused(response.status, text);
          return { ok: true, text: response.headers.get("content-type")?.includes("json") ? shorten(text) : text };
        },
      }),
      defineTool({
        name: "create_pull_request",
        description: "push したブランチから PR を作る。同じブランチの開いた PR があれば、作らずにその URL を返す。",
        input: object({
          repository: string().describe("「持ち主/名前」の形"),
          head: string().min(1).describe("push したブランチの名前"),
          base: string().min(1).optional().describe("取り込む先のブランチ。書かなければ、リポジトリの既定のブランチ"),
          title: string().min(1).max(256),
          body: string().max(60_000).describe("何をなぜ変えたか、どう確かめたか。Markdown"),
          draft: boolean().optional().describe("true なら下書きにする"),
        }),
        approval: "ask",
        summary: ({ repository, title }) => `${repository} に PR「${title}」を作る`,
        refuse: ({ repository }) => (allowed.has(repository.toLowerCase()) ? null : notAllowed(repository)),
        async run({ repository, head, base, title, body, draft = false }, context) {
          const { signal } = context;
          const name = allowed.get(repository.toLowerCase());
          if (!name) return { ok: false, text: notAllowed(repository) };
          const [owner] = name.split("/");
          const open = await call(`repos/${name}/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}`, signal);
          if (!open.ok) return refused(open.status, await open.text());
          const [existing] = (await open.json()) as Opened[];
          if (existing) return opened(context, name, existing, "このブランチの PR は、もうあります");

          let target = base;
          if (target === undefined) {
            const repo = await call(`repos/${name}`, signal);
            if (!repo.ok) return refused(repo.status, await repo.text());
            target = ((await repo.json()) as { default_branch: string }).default_branch;
          }
          const created = await call(`repos/${name}/pulls`, signal, { body: { title, body, head, base: target, draft } });
          // 5xx では、作られたかどうか分からない。
          if (created.status >= 500) throw new Error(`GitHub が ${created.status} を返しました`);
          if (!created.ok) return refused(created.status, await created.text());
          return opened(context, name, (await created.json()) as Opened, "PR を作りました");
        },
      }),
      defineTool({
        name: "watch_pull_request",
        description: "開いている PR を見張る。CI の失敗、コンフリクト、コメントがあれば、この会話の続きが始まる。自分で作った PR は、もう見張っている。",
        input: object({
          repository: string().describe("「持ち主/名前」の形"),
          number: int().min(1),
          stop: boolean().optional().describe("true なら、見張りをやめる"),
        }),
        approval: "run",
        async run({ repository, number, stop = false }, context) {
          const name = allowed.get(repository.toLowerCase());
          if (!name) return { ok: false, text: notAllowed(repository) };
          if (stop) {
            await context.watch(subjectOf(name, number), "", false);
            return { ok: true, text: `${subjectOf(name, number)} の見張りをやめました。` };
          }
          const response = await call(`repos/${name}/pulls/${number}`, context.signal);
          if (!response.ok) return refused(response.status, await response.text());
          const pull = (await response.json()) as Opened & { state: string };
          if (pull.state !== "open") return { ok: false, text: "この PR は、もう閉じています。" };
          return opened(context, name, pull, "見張りを始めました");
        },
      }),
    ],
  };
}

type Opened = { html_url: string; number: number; title: string };

const subjectOf = (name: string, number: number) => `${name}#${number}`;

async function opened(context: ToolContext, name: string, { number, title, html_url }: Opened, text: string): Promise<ToolOutput> {
  await context.watch(subjectOf(name, number), `${subjectOf(name, number)} ${title}`);
  return { ok: true, text: `${text}: ${html_url}` };
}

function refused(status: number, text: string): ToolOutput {
  const hint = status === 404 ? "ないか、この鍵では見えません。" : "";
  return { ok: false, text: `GitHub が ${status} を返しました。${hint}\n${text.slice(0, 2_000)}` };
}

/** モデルが読まなくてよい項目（ほかの API の URL、内部の番号、人の詳しい情報）を省く。 */
function shorten(text: string): string {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return text; }
  return JSON.stringify(value, (key, item: unknown) => {
    if ((key.endsWith("_url") && key !== "html_url") || ["url", "node_id", "_links", "gravatar_id", "reactions", "performed_via_github_app"].includes(key)) return undefined;
    if (key !== "" && typeof item === "object" && item !== null && "login" in item) return item.login;
    return item === null || (Array.isArray(item) && item.length === 0 && key !== "") ? undefined : item;
  }, 1);
}
