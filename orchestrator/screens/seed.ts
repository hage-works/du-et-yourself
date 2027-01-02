import type { Config } from "@du-et-yourself/core/config";
import { newChannel } from "@du-et-yourself/core/channels";
import { newId } from "@du-et-yourself/core/id";
import type { Memory, Message, NewRecord, Report, Schedule, TaskStep, Thread } from "@du-et-yourself/core/records";
import type { RedisStore } from "@du-et-yourself/core/redis/store";

/** 画面を撮るための、作り物の内容。だれでも見られる場所に置くので、本物の名前や場所は書かない。 */

const bot = { tools: [], toolsets: [], maxSteps: 80, systemPrompt: "見本" };

export const config: Config = {
  models: {
    claude: { plugin: "claude-pro", model: "claude-opus-5-6", maxRunsPerDay: 50, description: "難しい判断に向く。利用枠がある", settings: {} },
    home: { plugin: "llama-server", model: "local-35b", maxRunsPerDay: 500, description: "家の機械で動く。利用枠を使わない", settings: {} },
  },
  bots: [{ ...bot, id: "secretary", name: "秘書", llm: "claude" }, { ...bot, id: "engineer", name: "エンジニア", llm: "home" }],
  tools: {},
  channels: { lead: "secretary", work: "engineer" },
  store: { plugin: "none", settings: {} },
  auth: { plugin: "none", settings: {} },
  notices: { url: "http://localhost", through: [{ plugin: "slack", settings: {} }] },
};

const MINUTE = 60_000;

/** 戻り値は、撮るページのパス。 */
export async function seed(store: RedisStore): Promise<{ channel: string; asking: string; working: string; watched: string }> {
  const start = Date.now() - 90 * MINUTE;
  const at = (minutes: number) => start + minutes * MINUTE;
  const records: NewRecord[] = [];
  const channelOf = (name: string, topic: string) => {
    const [id, lead] = [newId(), newId()];
    records.push(...newChannel(id, lead, { name, topic, leadBotId: "secretary", workBotId: "engineer" }, null, at(0)));
    return { id, lead };
  };
  const say = (threadId: string, role: Message["role"], minutes: number, text: string, over: Partial<Message> = {}) => {
    const id = newId(at(minutes));
    records.push({ table: "messages", id, data: { threadId, role, text, createdAt: at(minutes), ...over } });
    return id;
  };
  const threadIn = (channelId: string | undefined, title: string, minutes: number, lastReport?: Report) => {
    const id = newId();
    const data: Thread = {
      botId: channelId ? "engineer" : "secretary", title, createdAt: at(minutes), updatedAt: at(minutes), ...(channelId && { channelId, role: "work" }), ...(lastReport && { lastReport }),
    };
    records.push({ table: "threads", id, data });
    return id;
  };
  const stepIn = (threadId: string, taskId: string, tool: string, minutes: number, input: object, over: Partial<TaskStep> = {}) => {
    const id = newId(at(minutes));
    records.push({
      table: "task_steps", id, data: { threadId, taskId, tool, input: JSON.stringify(input), state: "done", startedAt: at(minutes), ...(over.state !== "waiting" && { finishedAt: at(minutes), output: "終了コード: 0" }), ...over },
    });
    return id;
  };
  const claude = { llm: "claude", model: "claude-opus-5-6", effort: "medium" as const, chosenBy: "person" as const };
  const local = { llm: "home", model: "local-35b", chosenBy: "default" as const };

  const app = channelOf("買い物アプリ", "octo/shop を直す。\n- PR は小さく分ける。\n- 文は日本語で書く。");
  channelOf("読書メモ", "読んだ本の要点を残す。");
  channelOf("とても長い名前を付けたチャンネルが一覧で崩れないことを確かめる", "");

  const done: Report = { kind: "done", summary: "税込みの計算を直し、PR 12 を作りました。小数の丸めが品目ごとになっていたのが原因です。**マージしてください。**", at: at(20) };
  const question: Report = { kind: "question", summary: "在庫が 0 の品を、一覧から消すか、灰色で残すか、どちらにしますか？", at: at(34) };
  const blocked: Report = { kind: "blocked", summary: "パッケージの配布元が応答しないので、テストを流せません。", at: at(40) };
  const tax = threadIn(app.id, "税込み価格のずれを直す", 2, done);
  const stock = threadIn(app.id, "在庫 0 の品の見せ方", 30, question);
  const plain = threadIn(undefined, "来週の予定の整理", 10);
  const update = threadIn(app.id, "部品の更新", 31, blocked);
  const asking = threadIn(app.id, "注文履歴を CSV で書き出せるようにする", 45);
  const working = threadIn(app.id, "検索が遅い原因を調べて、インデックスの追加とクエリの書き換えのどちらがよいかを比べる", 70);

  say(app.lead, "user", 1, "合計の税込み価格が 1 円ずれることがある。直して");
  say(app.lead, "bot", 3, "「税込み価格のずれを直す」を始めました。", { answeredBy: claude });
  say(app.lead, "report", 20, done.summary, { report: { threadId: tax, title: "税込み価格のずれを直す", kind: "done" } });
  say(app.lead, "user", 29, "ありがとう。あと、在庫 0 の品が見づらいのと、部品の更新もお願い");
  say(app.lead, "bot", 32, "2 つに分けて始めました。\n\n- 在庫 0 の品の見せ方\n- 部品の更新", { answeredBy: claude });
  say(app.lead, "report", 34, question.summary, { report: { threadId: stock, title: "在庫 0 の品の見せ方", kind: "question" } });
  say(app.lead, "report", 40, blocked.summary, { report: { threadId: update, title: "部品の更新", kind: "blocked" } });
  say(app.lead, "user", 44, "注文履歴を CSV で出したい");
  say(app.lead, "bot", 46, "「注文履歴を CSV で書き出せるようにする」を始めました。", { answeredBy: claude });

  const csv = newId();
  say(asking, "user", 45, "注文履歴を CSV で出したい", { copiedFrom: newId() });
  say(asking, "lead", 45.1, "対象は octo/shop。列は、画面の注文履歴と同じにする。");
  stepIn(asking, csv, "shell", 46, { command: "git clone https://github.com/octo/shop && cd shop && pnpm install && pnpm test" });
  stepIn(asking, csv, "read_file", 47, { path: "shop/src/orders/history.ts" });
  stepIn(asking, csv, "edit_file", 50, { path: "shop/src/orders/history.ts", oldText: "export function history", newText: "export function toCsv" });
  stepIn(asking, csv, "shell", 52, { command: "cd shop && pnpm test" }, { state: "failed", output: "終了コード: 1\nnot ok 3 - コンマを含む品名" });
  stepIn(asking, csv, "shell", 55, { command: "cd shop && pnpm test && git push origin duet/0123456789ab/csv" });
  const pull = {
    repository: "octo/shop", head: "duet/0123456789ab/csv", title: "注文履歴を CSV で書き出せるようにする",
    body: "Before: 注文履歴は画面で見るだけで、表計算に移すには手で写すしかありませんでした。\n\nAfter: 「書き出す」を押すと、画面と同じ列の CSV が保存されます。\n\n品名にコンマと改行が入っていても、列がずれません。",
  };
  const waiting = stepIn(asking, csv, "create_pull_request", 56, pull, { state: "waiting" });
  records.push({
    table: "approvals", id: waiting, data: {
      threadId: asking, tool: "create_pull_request", llm: "home", summary: "octo/shop に PR「注文履歴を CSV で書き出せるようにする」を作る", input: JSON.stringify(pull),
      state: "waiting", requestedAt: at(56), expiresAt: at(56) + 24 * 60 * MINUTE,
    },
  });
  say(asking, "bot", 57, "書き出しを足し、テストは全部通りました。PR を作る許可を待っています。\n\n| 列 | 中身 |\n| --- | --- |\n| 注文日 | `2027-01-02` の形 |\n| 品名 | コンマと改行は引用符で囲む |\n\n```ts\nexport const toCsv = (orders: Order[]) => orders.map(row).join(\"\\r\\n\");\n```", { taskId: csv, answeredBy: local });

  const memory = (data: Omit<Memory, "scope" | "owner" | "createdAt" | "updatedAt">, minutes: number, over: Partial<Memory> = {}) =>
    records.push({ table: "memories", id: newId(at(minutes)), data: { scope: "person", owner: "", ...data, createdAt: at(minutes), updatedAt: at(minutes), ...over } });
  memory({ kind: "rule", text: "答えは結論から書く" }, 1);
  memory({ kind: "rule", text: "コミットの文と PR の題は日本語で書く", quote: "コミットと PR は、これからは日本語にしてね。英語だと後で探せないから", threadId: tax, botId: "engineer" }, 2);
  memory({ kind: "rule", text: "図の矢印は、左から右か、上から下へ引く", topic: "図を描くとき", quote: "矢印は左から右へ", threadId: plain, botId: "secretary" }, 3);
  memory({ kind: "note", text: "テストは pnpm test で 40 秒ほどかかる", topic: "octo/shop", threadId: tax, botId: "engineer", area: "買い物" }, 4);
  memory({ kind: "rule", text: "PR は 1 つの目的ごとに分ける", quote: "PR は小さく分けて", threadId: tax, botId: "engineer" }, 5, { scope: "channel", owner: app.id });
  const learned = newId();
  stepIn(asking, learned, "remember", 58, { kind: "rule", text: "CSV の改行は CRLF にする", topic: "CSV を書くとき", quote: "改行は CRLF で" });
  say(asking, "user", 57.5, "改行は CRLF で。次からもそうして");
  say(asking, "bot", 59, "CRLF にしてあります。次の会話からもそうします。", { taskId: learned, answeredBy: local });

  const schedule = (data: Pick<Schedule, "title" | "prompt" | "when"> & Partial<Schedule>) => {
    const id = newId();
    records.push({ table: "schedules", id, data: { owner: "", threadId: plain, messageId: newId(), botId: "secretary", state: "on", nextAt: Date.now() + 13 * 60 * MINUTE, createdAt: at(12), updatedAt: at(12), ...data } });
    return id;
  };
  const weekday = { title: "朝の Issue の確認", prompt: "octo/shop に新しい Issue が来ていないかを見て、来ていたら、中身と、急ぐかどうかを伝える" };
  schedule({ ...weekday, when: { repeat: "weekly", days: ["mon", "tue", "wed", "thu", "fri"], time: "09:00" }, pick: { llm: "claude", model: "claude-sonnet-5-6", effort: "low" }, lastAt: at(5), lastThreadId: tax });
  schedule({ title: "部品の更新", prompt: "octo/shop の部品に新しい版が出ていないかを調べ、あれば更新の PR を作る", when: { repeat: "monthly", day: 31, time: "21:00" }, state: "off", nextAt: null });
  schedule({ title: "とても長い名前を付けた予定が一覧で崩れないことを確かめるための見本", prompt: "買い物の一覧を見直すように伝える", when: { repeat: "interval", minutes: 180, from: at(12) } });
  const watch = newId();
  records.push({ table: "watches", id: watch, data: { threadId: tax, owner: "", toolset: "github", subject: "octo/shop#12", title: "octo/shop#12 税込みの計算を、合計してから丸める", state: "on", wakes: 1, nextAt: Date.now() + 60 * MINUTE, startedAt: at(19), changedAt: at(23) } });

  say(tax, "user", 2, "合計の税込み価格が 1 円ずれることがある。直して", { copiedFrom: newId() });
  say(tax, "bot", 20, "品目ごとに丸めていたのを、合計してから丸めるように直しました。", { taskId: newId(), answeredBy: local });
  say(tax, "event", 23, "CI が失敗しました（コミット 1a2b3c4）。\n- check（ログは github_read の repos/octo/shop/actions/jobs/34567/logs）", { event: { kind: "watch", id: watch, title: "octo/shop#12 税込みの計算を、合計してから丸める" } });
  say(tax, "bot", 26, "丸めた後の型が合っていなかったので直し、同じブランチに push しました。", { taskId: newId(), answeredBy: local });
  say(tax, "event", 29, "CI がすべて通りました（コミット 5d6e7f8）。", { event: { kind: "watch", id: watch, title: "octo/shop#12 税込みの計算を、合計してから丸める" } });
  say(plain, "user", 10, "来週の予定を整理したい");
  say(plain, "bot", 11, "締め切りの近いものから並べましょう。", { answeredBy: { ...claude, chosenBy: "ai", reason: "優先順位の判断が要るため" } });
  await store.write(records);

  // 動いているスレッドと、順番を待っているスレッド。
  const submit = (threadId: string, text: string) => {
    const id = newId();
    return store.submit(threadId, id, [{ table: "messages", id, data: { threadId, role: "user", text, createdAt: Date.now() } }]);
  };
  await submit(working, "検索が遅い。原因を調べて");
  const claim = (await store.claim(newId(), 10 * MINUTE))!;
  await store.writeAs(claim, [{
    table: "task_steps", id: newId(), data: { threadId: working, taskId: claim.taskId, tool: "shell", input: JSON.stringify({ command: "cd shop && EXPLAIN=1 pnpm run bench --filter search" }), state: "running", startedAt: Date.now() },
  }]);
  await submit(update, "配布元が戻ったので、もう一度");
  return { channel: `/channel/${app.id}`, asking: `/chat/${asking}`, working: `/chat/${working}`, watched: `/chat/${tax}` };
}
