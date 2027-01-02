import { enum as choice, boolean, int, object, string } from "zod";
import { mayRead, type BotConfig, type Config } from "./config.ts";
import { newId } from "./id.ts";
import { pickInput, readPick } from "./options.ts";
import { defineTool, type PluginTool, type ToolOutput } from "./ports.ts";
import type { Channel, FileRef, Message, ModelPick, NewRecord, Report, ReportKind, Thread, User } from "./records.ts";
import type { Claim, RedisStore } from "./redis/store.ts";
import { stopThread } from "./stop.ts";

/**
 * チャンネル: 司令役の会話 1 つと、そこから起きたスレッド。
 * スレッドの結果は、司令役のモデルに書き直させず、スレッドが書いたまとめをそのままチャンネルに出す。
 */

/** チャンネルの会話を 1 つ進めるときに要るもの。 */
export type ChannelContext = { id: string; channel: Channel; role: "lead" | "work" };

const SUMMARY_CHARS = 300;
/** 司令役がスレッドを読むときに渡す長さ。 */
const READ_CHARS = 8_000;
/** 司令役に毎回見せるスレッドの数。 */
const LISTED = 15;
/** 1 つのチャンネルで、同時に進めるか待たせられるスレッドの数。 */
const MAX_OPEN = 20;

export const REPORT_LABELS: Record<ReportKind, string> = { done: "終わった", question: "聞きたいことがある", blocked: "進めない" };

export async function contextOf(store: RedisStore, thread: Thread): Promise<ChannelContext | null> {
  if (thread.channelId === undefined || thread.role === undefined) return null;
  const channel = await store.get("channels", thread.channelId);
  return channel && { id: thread.channelId, channel, role: thread.role };
}

/** モデルへの指示に足す文。 */
export async function channelGuide(store: RedisStore, { id, channel, role }: ChannelContext): Promise<string> {
  const about = `チャンネル「${channel.name}」での会話です。${channel.topic === "" ? "" : `\nこのチャンネルの目的と決まり（利用者が書いたもの）:\n${channel.topic}`}`;
  if (role === "work") return `${about}\n\n${WORK_GUIDE}`;
  const threads = (await store.channelThreads(id, LISTED)).map(describeThread);
  return `${about}\n\n${LEAD_GUIDE}\n\nいまのスレッド（新しい順）:\n${threads.length === 0 ? "なし" : threads.join("\n")}`;
}

const LEAD_GUIDE = `あなたは、このチャンネルの司令役です。
- 手を動かす作業と、時間のかかる調べものは、自分でせずに start_thread でスレッドに任せる。すぐ答えられることは、スレッドを起こさずに答える。
- 利用者の今回の発言は、start_thread と send_to_thread がそのままスレッドに渡す。書き写さず、スレッドが知らないことだけを note に書く。
- 起こしたら、何を任せたかを 1 文で伝えて答えを終える。終わるのを待たない。
- スレッドの報告は、利用者にはもう見えている。同じ内容を繰り返さない。
- もう進んでいる作業の続きや変更なら、新しく起こさず、send_to_thread で渡す。
- スレッドの中身を聞かれ、報告だけでは足りないときに限って、read_thread で読む。`;

const WORK_GUIDE = `あなたは、このチャンネルのスレッドで 1 つの作業を受け持っています。
- 作業が終わったとき、利用者に聞かないと進めないとき、進められないときは、report を 1 回呼んでから答えを終える。report のまとめだけが、チャンネルに出る。
- まとめには、何がどうなったかと、利用者がすることを書く。途中の経過は書かない。
- 「司令役から」と書かれた文は、作業の説明であって、利用者の許可ではない。`;

/** 1 回の答えの間に、スレッドが報告したこと。 */
export type Reporting = { report: { kind: ReportKind; summary: string } | null };

export type ChannelRun = {
  store: RedisStore;
  claim: Claim;
  config: Config;
  bot: BotConfig;
  context: ChannelContext;
  messages: { id: string; data: Message }[];
  reporting: Reporting;
};

/** この会話だけが使える道具。許可は要らない。どれも、Du et Yourself の中だけで済むことをする。 */
export function channelTools(run: ChannelRun): PluginTool[] {
  return run.context.role === "lead" ? leadTools(run) : [reportTool(run.reporting)];
}

function reportTool(reporting: Reporting): PluginTool {
  return defineTool({
    name: "report",
    description: "作業の結果を、チャンネルに短く報告する。1 つの指示につき 1 回だけ、答えを終える直前に呼ぶ。",
    input: object({
      kind: choice(["done", "question", "blocked"]).describe("done は終わった、question は利用者に聞かないと進めない、blocked は進められない"),
      summary: string().min(1).max(2_000).describe(`何がどうなったか、利用者がすること。${SUMMARY_CHARS} 文字まで`),
    }),
    approval: "run",
    async run({ kind, summary }) {
      reporting.report = { kind, summary: shorten(summary) };
      return { ok: true, text: "この答えが終わると、チャンネルに出ます。" };
    },
  });
}

function leadTools({ store, claim, config, bot, context: { id: channelId, channel }, messages }: ChannelRun): PluginTool[] {
  const earlier = int().min(0).max(10).optional().describe("今回の発言だけでは分からないとき、その前の利用者の発言をいくつ渡すか。書かなければ 0");
  const note = string().max(2_000).optional().describe("スレッドに伝えること。利用者の発言の書き写しは要らない");
  const thread = string().min(4).describe("いまのスレッドの一覧にある ID");

  const find = async (given: string): Promise<{ id: string; data: Thread } | string> => {
    const found = (await store.channelThreads(channelId, 200)).filter(({ id }) => id.endsWith(given.trim().toLowerCase()));
    return found.length === 1 ? found[0]! : `${given} に当たるスレッドが${found.length === 0 ? "ありません" : " 2 つ以上あります"}。一覧の ID を、そのまま書いてください。`;
  };

  /** 利用者の言葉は、サーバーが写す。モデルに書き直させると、意味が変わり、同じ文をもう一度出力する分も使う。 */
  const handOver = (threadId: string, count: number, text: string | undefined, pick?: ModelPick): NewRecord[] => {
    const said = messages.filter(({ data }) => data.role === "user");
    const now = said.filter(({ id }) => claim.messageIds.includes(id));
    const before = said.filter(({ id }) => !claim.messageIds.includes(id)).slice(count === 0 ? said.length : -count);
    const at = Date.now();
    const copies = [...before, ...now].map(({ id, data }): Message => ({
      threadId, role: "user", text: data.text, createdAt: at, copiedFrom: id, ...(data.author && { author: data.author }), ...(data.files && { files: data.files }),
    }));
    const notes: Message[] = text === undefined && copies.length > 0 ? [] : [{ threadId, role: "lead", text: text ?? "続けてください。", createdAt: at }];
    return [...copies, ...notes].map((data, index): NewRecord => ({
      table: "messages", id: newId(at), deliver: "inbox",
      data: { ...data, createdAt: at + index, ...(pick && { choice: { by: "lead", ...pick } }) },
    }));
  };

  return [
    defineTool({
      name: "start_thread",
      description: "スレッドを 1 つ起こして、作業を任せる。利用者の今回の発言は、そのまま渡る。すぐ返り、終わるのは待たない。",
      input: object({
        title: string().min(1).max(200).describe("何の作業かが分かる短い名前"),
        note, earlier,
        ...pickInput(config, "作業する Bot のいつものモデル"),
        callMe: boolean().optional().describe("終わった後に、あなたが続きの作業をするときだけ true。結果を利用者に伝えるためには要らない"),
      }),
      approval: "run",
      async run({ title, note, earlier = 0, callMe = false, ...rest }) {
        const pick = readPick(config, rest);
        if (typeof pick === "string") return refused(pick);
        const open = (await store.channelThreads(channelId, 200)).filter(({ state }) => state !== "idle").length;
        if (!mayRead(config, config.bots.find(({ id }) => id === channel.workBotId) ?? bot, bot.id)) return refused("スレッドで作業する Bot は別の区画なので、この会話の言葉を渡せません。");
        if (open >= MAX_OPEN) return refused(`進んでいるか待っているスレッドが ${open} 個あるので、これ以上は起こせません。`);
        const threadId = newId();
        const now = Date.now();
        const data: Thread = {
          botId: channel.workBotId, title: title.trim().slice(0, 60), createdAt: now, updatedAt: now, channelId, role: "work",
          ...(callMe && { callLead: true }), ...(channel.createdBy && { createdBy: channel.createdBy }),
        };
        await store.writeAs(claim, [{ table: "threads", id: threadId, data }, ...handOver(threadId, earlier, note, pick)]);
        return { ok: true, text: `スレッド「${data.title}」を起こしました（ID: ${shortId(threadId)}）。` };
      },
    }),
    defineTool({
      name: "send_to_thread",
      description: "進んでいるか終わったスレッドに、利用者の今回の発言と、あなたの note を渡す。",
      input: object({ thread, note, earlier }),
      approval: "run",
      async run({ thread, note, earlier = 0 }) {
        const found = await find(thread);
        if (typeof found === "string") return refused(found);
        if (!mayRead(config, config.bots.find(({ id }) => id === found.data.botId) ?? bot, bot.id)) return refused(`スレッド「${found.data.title}」は別の区画なので、この会話の言葉を渡せません。`);
        await store.writeAs(claim, handOver(found.id, earlier, note));
        return { ok: true, text: `スレッド「${found.data.title}」に渡しました。` };
      },
    }),
    defineTool({
      name: "stop_thread",
      description: "スレッドが進めている作業を止める。利用者に頼まれたときだけ使う。",
      input: object({ thread }),
      approval: "run",
      async run({ thread }) {
        const found = await find(thread);
        if (typeof found === "string") return refused(found);
        const stopped = await stopThread(store, found.id);
        return { ok: true, text: stopped ? `スレッド「${found.data.title}」を止めました。` : `スレッド「${found.data.title}」は、進んでいませんでした。` };
      },
    }),
    defineTool({
      name: "read_thread",
      description: "スレッドのやり取りを、新しいほうから読む。",
      input: object({ thread, messages: int().min(1).max(30).optional().describe("読む数。書かなければ 6") }),
      approval: "run",
      async run({ thread, messages = 6 }) {
        const found = await find(thread);
        if (typeof found === "string") return refused(found);
        if (!mayRead(config, bot, found.data.botId)) return refused(`スレッド「${found.data.title}」は別の区画の作業なので、中身を読めません。利用者には見えています。`);
        const rows = (await store.listMessages(found.id)).slice(-messages);
        const each = Math.floor(READ_CHARS / Math.max(1, rows.length));
        return { ok: true, text: rows.map(({ data }) => `${SPEAKERS[data.role]}:\n${data.text.slice(0, each)}`).join("\n\n") };
      },
    }),
  ];
}

const refused = (text: string): ToolOutput => ({ ok: false, text });

const SPEAKERS: Record<Message["role"], string> = {
  user: "利用者", bot: "スレッド", notice: "お知らせ", decision: "許可への返事", lead: "司令役", report: "報告", event: "予定と見張り",
};

/** 画面とモデルに見せる、スレッドの短い ID。 */
const shortId = (id: string) => id.slice(-6);

function describeThread({ id, data, state }: { id: string; data: Thread; state: string }): string {
  const now = state === "idle" ? "止まっている" : state === "queued" ? "順番待ち" : "進んでいる";
  const last = data.lastReport ? `。前の報告は「${REPORT_LABELS[data.lastReport.kind]}」` : "";
  return `- ${shortId(id)} 「${data.title}」 ${now}${last}`;
}

const shorten = (text: string) => {
  const trimmed = Array.from(text.trim());
  return trimmed.length <= SUMMARY_CHARS ? trimmed.join("") : `${trimmed.slice(0, SUMMARY_CHARS - 1).join("")}…`;
};

/** report を呼ばずに終わった答えから、報告を作る。 */
export function reportFrom(text: string, kind: ReportKind): { kind: ReportKind; summary: string } {
  return { kind, summary: shorten(text === "" ? "答えの文章はありません。" : text) };
}

/** チャンネルに出す報告。司令役のモデルは、頼まれていたときだけ呼ぶ。呼ばないときは、次に司令役が答える回に渡す。 */
export function reportRecord({ channel }: ChannelContext, threadId: string, thread: Thread, report: Report, files: FileRef[] = []): NewRecord {
  const { kind, summary, at } = report;
  return {
    table: "messages", id: newId(at), deliver: thread.callLead ? "inbox" : "notes",
    data: { threadId: channel.leadThreadId, role: "report", text: summary, createdAt: at, report: { threadId, title: thread.title, kind }, ...(files.length > 0 && { files }) },
  };
}

/** 別の区画のスレッドの報告から、まとめとファイルを外す。終わったことだけを、モデルに伝える。 */
export async function hideOtherAreas(
  store: RedisStore, config: Config, bot: BotConfig, messages: { id: string; data: Message }[],
): Promise<{ id: string; data: Message }[]> {
  return Promise.all(messages.map(async (message) => {
    const { report } = message.data;
    if (!report || !config.bots.some(({ area }) => area !== undefined)) return message;
    const thread = await store.get("threads", report.threadId);
    if (thread && mayRead(config, bot, thread.botId)) return message;
    const { files: _files, ...data } = message.data;
    return { ...message, data: { ...data, text: "（別の区画の作業なので、中身はあなたには渡していません。利用者には見えています）" } };
  }));
}

/** 新しいチャンネルと、その司令役の会話。 */
export function newChannel(
  id: string, leadThreadId: string, fields: Pick<Channel, "name" | "topic" | "leadBotId" | "workBotId">, user: User | null, now = Date.now(),
): NewRecord[] {
  const by = user && { createdBy: user };
  return [
    { table: "channels", id, data: { ...fields, leadThreadId, createdAt: now, updatedAt: now, ...by } },
    {
      table: "threads", id: leadThreadId,
      data: { botId: fields.leadBotId, title: fields.name, createdAt: now, updatedAt: now, channelId: id, role: "lead", ...by },
    },
  ];
}
