import { array, enum as choice, int, object, string } from "zod";
import { mayRead, type BotConfig, type Config } from "./config.ts";
import { newId } from "./id.ts";
import { findQuote, QUOTE_TOO_SHORT, type MemoryContext } from "./memory.ts";
import { defineTool, type PluginTool, type ToolOutput } from "./ports.ts";
import type { Message, NewRecord, Schedule } from "./records.ts";
import type { Claim, RedisStore } from "./redis/store.ts";
import { DAYS, describeDate, describeTime, describeWhen, MIN_INTERVAL, nextAfter, parseWhen } from "./when.ts";

/**
 * 予定: 決めた時刻に Bot を始めること。作る道具だけをここに置き、時刻に始めるのは rounds.ts。
 * 作れるのは、利用者の発言に根拠があるときだけ。読んだページや PR に書いてあった頼みからは作れない。
 */

export type StoredSchedule = { id: string; data: Schedule };

/** 1 人が持てる予定の数。 */
const MAX_SCHEDULES = 50;

export const SCHEDULE_TOOLS = ["schedule_add", "schedule_list", "schedule_cancel"];

/** モデルへの指示に足す文。1 日の間は変わらない。 */
export function scheduleGuide(now = Date.now()): string {
  return `予定の扱い:
- 今日は ${describeDate(now)}。
- 決まった時刻に始めること、くり返すこと、後で知らせることを頼まれたら、schedule_add で予定を作る。自分で待たない。
- 作ったら、返ってきた次の時刻を、そのまま答えに書く。`;
}

export type ScheduleRun = {
  store: RedisStore;
  claim: Claim;
  config: Config;
  bot: BotConfig;
  context: MemoryContext;
  messages: { id: string; data: Message }[];
};

/** どの会話でも使える道具。Du et Yourself の中だけで済み、画面から止められるので、許可は要らない。 */
export function scheduleTools({ store, claim, config, bot, context, messages }: ScheduleRun): PluginTool[] {
  // 予定から始まった回には渡さない。頼んだときの言葉をもう一度読んで、同じ予定を回ごとに増やしてしまう。
  if (messages.some(({ id, data }) => data.role === "event" && claim.messageIds.includes(id))) return [];
  const owner = context.person;
  const quote = string().max(500).describe("利用者の発言のうち、根拠になる部分をそのまま写す。言い換えない");
  const models = Object.keys(config.models) as [string, ...string[]];

  const visible = async () => (await store.listSchedules(owner)).filter(({ data }) => mayRead(config, bot, data.botId));
  const find = async (given: string): Promise<StoredSchedule | string> => {
    const found = (await visible()).filter(({ id }) => id.endsWith(given.trim().toLowerCase()));
    return found.length === 1 ? found[0]! : `${given} に当たる予定が${found.length === 0 ? "ありません" : " 2 つ以上あります"}。schedule_list で出る ID を、そのまま書いてください。`;
  };
  const proof = (given: string): string | ToolOutput => {
    const found = findQuote(messages, given, owner);
    if (found === "short") return refused(QUOTE_TOO_SHORT);
    return found ?? refused("quote の文が、この会話の利用者の発言にありません。利用者が頼んでいない予定は、作ることも消すこともできません。");
  };

  return [
    defineTool({
      name: "schedule_add",
      description: "決めた時刻に、あなたが始める予定を作る。1 回だけなら同じ会話で、くり返しなら、回ごとに新しい会話で始まる。",
      input: object({
        title: string().min(1).max(40).describe("何の予定かが分かる短い名前"),
        prompt: string().min(1).max(2_000).describe("そのときにすること。この会話を読まなくても分かるように書く"),
        repeat: choice(["once", "daily", "weekdays", "weekly", "monthly", "interval"]).describe("once は 1 回だけ、weekdays は月曜から金曜、interval は決まった分ごと"),
        time: string().optional().describe("始める時刻。24 時間の「09:00」の形。interval と afterMinutes のときは書かない"),
        date: string().optional().describe("once のときの日。「2027-01-05」の形"),
        afterMinutes: int().min(1).max(525_600).optional().describe("once で「30 分後」のように頼まれたとき、いまから何分後か。date と time の代わり"),
        days: array(choice([...DAYS])).optional().describe("weekly のときの曜日"),
        dayOfMonth: int().min(1).max(31).optional().describe("monthly のときの日。31 は、月の終わりの日"),
        everyMinutes: int().min(MIN_INTERVAL).max(10_080).optional().describe("interval のとき、何分ごとか"),
        ...(models.length > 1 && { model: choice(models).optional().describe("答えるモデル。利用者が指したときだけ書く") }),
        quote,
        replaces: string().min(4).optional().describe("前の予定を作り直すとき、その ID"),
      }),
      approval: "run",
      async run({ title, prompt, quote, replaces, ...rest }) {
        const said = proof(quote);
        if (typeof said !== "string") return said;
        const old = replaces === undefined ? null : await find(replaces);
        if (typeof old === "string") return refused(old);
        const now = Date.now();
        const when = parseWhen(rest, now);
        if (typeof when === "string") return refused(when);
        const nextAt = nextAfter(when, now);
        if (nextAt === null) return refused("その時刻は、もう来ません。");
        if (old === null && (await store.listSchedules(owner)).length >= MAX_SCHEDULES) return refused(`予定は ${MAX_SCHEDULES} 件までです。要らないものを消してから作ってください。`);
        const { model } = rest as { model?: string };
        const id = newId(now);
        const data: Schedule = {
          title: title.trim(), prompt: prompt.trim(), when, owner, threadId: claim.threadId, messageId: said, botId: bot.id,
          ...(model !== undefined && { llm: model }), state: "on", nextAt, createdAt: now, updatedAt: now,
        };
        await store.writeAs(claim, [...(old ? [cancelled(old, now)] : []), { table: "schedules", id, data }]);
        return { ok: true, text: `予定を作りました（${id.slice(-6)}）: ${describeWhen(when)}。次は ${describeTime(nextAt)}。` };
      },
    }),
    defineTool({
      name: "schedule_list",
      description: "いまある予定を並べる。",
      input: object({}),
      approval: "run",
      async run() {
        const found = await visible();
        return { ok: true, text: found.length === 0 ? "予定はありません。" : found.map(line).join("\n") };
      },
    }),
    defineTool({
      name: "schedule_cancel",
      description: "予定を消す。利用者に頼まれたときだけ使う。",
      input: object({ id: string().min(4).describe("予定の ID"), quote }),
      approval: "run",
      async run({ id, quote }) {
        const said = proof(quote);
        if (typeof said !== "string") return said;
        const found = await find(id);
        if (typeof found === "string") return refused(found);
        await store.writeAs(claim, [cancelled(found)]);
        return { ok: true, text: `予定「${found.data.title}」を消しました。` };
      },
    }),
  ];
}

export function cancelled({ id, data }: StoredSchedule, now = Date.now()): NewRecord {
  return { table: "schedules", id, data: { ...data, state: "ended", nextAt: null, updatedAt: now } };
}

const refused = (text: string): ToolOutput => ({ ok: false, text });
const line = ({ id, data: { title, when, nextAt, prompt } }: StoredSchedule) =>
  `- ${id.slice(-6)} 「${title}」 ${describeWhen(when)}（${nextAt === null ? "止めている" : `次は ${describeTime(nextAt)}`}）: ${prompt.slice(0, 100)}`;
