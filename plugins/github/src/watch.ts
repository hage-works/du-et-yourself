import type { WatchRequest, WatchResult } from "@du-et-yourself/core/ports";

/**
 * 開いている PR の変化を見る。CI の失敗、コンフリクト、書き込める人のコメントとレビューで Bot を始め、
 * CI の成功と承認は会話に残すだけにする。だれでも書ける公開リポジトリで、知らない人の言葉が Bot を始めないように、
 * 書き込める人かどうかを 1 人ずつ確かめる（author_association は、所属を公開していない人を CONTRIBUTOR と返す）。
 */

/** 前に見たところ。 */
type Cursor = {
  /** 結果を知らせたコミットと、その結果。 */
  checks?: string;
  /** コンフリクトを知らせたコミット。 */
  conflict?: string;
  /** 見終わった言葉のうち、最後のものの時刻と、種類ごとの最後の ID。 */
  at: string;
  comment: number;
  inline: number;
  review: number;
};

type Pull = { state: string; merged: boolean; title: string; mergeable_state: string; head: { sha: string } };
type CheckRun = { id: number; name: string; status: string; conclusion: string | null; app: { slug: string } | null };
type CommitStatus = { context: string; state: string };
type Words = { id: number; body: string | null; user: { login: string; type: string } | null; created_at?: string; submitted_at?: string; state?: string; path?: string; line?: number | null };

/** 失敗とする終わり方。cancelled は、新しい push で古い実行が止まったときにも付くので含めない。 */
const FAILED = new Set(["failure", "timed_out", "startup_failure", "action_required", "error"]);
const MAX_WORDS = 10;
const WORD_CHARS = 2_000;

export async function watchPull(get: (path: string) => Promise<Response>, name: string, number: number, { cursor: json, startedAt }: WatchRequest): Promise<WatchResult> {
  const read = async <T>(path: string): Promise<T> => {
    const response = await get(`repos/${name}/${path}`);
    if (!response.ok) throw new Error(`GitHub が ${path} に ${response.status} を返しました`);
    return (await response.json()) as T;
  };
  const found = await get(`repos/${name}/pulls/${number}`);
  const before: Cursor = json === undefined ? { at: new Date(startedAt).toISOString(), comment: 0, inline: 0, review: 0 } : JSON.parse(json);
  const same = JSON.stringify(before);
  if (found.status === 404) return { cursor: same, over: "PR が見えなくなったので、見張りをやめました。" };
  if (!found.ok) throw new Error(`GitHub が ${found.status} を返しました`);
  const pull = (await found.json()) as Pull;
  if (pull.merged) return { cursor: same, over: "マージされました。" };
  if (pull.state === "closed") return { cursor: same, over: "マージされずに閉じられました。" };

  const next: Cursor = { ...before };
  const wake: string[] = [];
  const note: string[] = [];
  const { sha } = pull.head;
  const commit = sha.slice(0, 7);

  const [{ check_runs: runs }, { statuses }] = await Promise.all([
    read<{ check_runs: CheckRun[] }>(`commits/${sha}/check-runs?per_page=100`), read<{ statuses: CommitStatus[] }>(`commits/${sha}/status?per_page=100`),
  ]);
  const finished = runs.every(({ status }) => status === "completed") && statuses.every(({ state }) => state !== "pending");
  if (finished && runs.length + statuses.length > 0) {
    const failed = [
      ...runs.filter(({ conclusion }) => FAILED.has(conclusion ?? "")).map(({ id, name: check, app }) => `- ${check}${app?.slug === "github-actions" ? `（ログは github_read の repos/${name}/actions/jobs/${id}/logs）` : ""}`),
      ...statuses.filter(({ state }) => FAILED.has(state)).map(({ context }) => `- ${context}`),
    ];
    next.checks = `${sha}:${failed.length > 0 ? "failed" : "passed"}`;
    if (next.checks !== before.checks) {
      if (failed.length > 0) wake.push(`CI が失敗しました（コミット ${commit}）。\n${failed.join("\n")}`);
      else note.push(`CI がすべて通りました（コミット ${commit}）。`);
    }
  }
  // GitHub が調べている途中は unknown を返すので、前に見たままにする。
  if (pull.mergeable_state === "dirty") {
    if (before.conflict !== sha) wake.push(`取り込む先とコンフリクトしています（コミット ${commit}）。`);
    next.conflict = sha;
  } else if (pull.mergeable_state !== "unknown") delete next.conflict;

  const since = encodeURIComponent(before.at);
  const [comments, inlines, reviews] = await Promise.all([
    read<Words[]>(`issues/${number}/comments?per_page=100&since=${since}`),
    read<Words[]>(`pulls/${number}/comments?per_page=100&since=${since}`),
    read<Words[]>(`pulls/${number}/reviews?per_page=100`),
  ]);
  const writers = new Map<string, boolean>();
  const mayWrite = async (login: string) => {
    if (!writers.has(login)) {
      const response = await get(`repos/${name}/collaborators/${encodeURIComponent(login)}/permission`);
      if (!response.ok && ![403, 404].includes(response.status)) throw new Error(`GitHub が ${response.status} を返しました`);
      writers.set(login, response.ok && ["admin", "write"].includes(((await response.json()) as { permission: string }).permission));
    }
    return writers.get(login)!;
  };
  const words: string[] = [];
  for (const [kind, list] of [["comment", comments], ["inline", inlines], ["review", reviews]] as const) {
    for (const { id, body, user, state, path, line, ...times } of list) {
      const at = times.created_at ?? times.submitted_at;
      // 書きかけのレビューには、出した時刻がない。
      if (at === undefined || id <= before[kind] || Date.parse(at) < Date.parse(before.at)) continue;
      next[kind] = Math.max(next[kind], id);
      if (Date.parse(at) > Date.parse(next.at)) next.at = at;
      if (!user || user.type === "Bot" || !(await mayWrite(user.login))) continue;
      if (state === "APPROVED") note.push(`${user.login} が承認しました。`);
      const text = body?.trim() ?? "";
      if (text === "" && state !== "CHANGES_REQUESTED") continue;
      const where = path === undefined ? "" : `（${path}${line ? `:${line}` : ""}）`;
      words.push(`${user.login} の${state === "CHANGES_REQUESTED" ? "直してほしいというレビュー" : state === undefined ? "コメント" : "レビュー"}${where}:\n${text.slice(0, WORD_CHARS)}`);
    }
  }
  wake.push(...words.slice(-MAX_WORDS));

  const cursor = JSON.stringify(next);
  if (wake.length > 0) return { cursor, wake: [...wake, ...note].join("\n\n") };
  return { cursor, ...(note.length > 0 && { note: note.join("\n") }) };
}
