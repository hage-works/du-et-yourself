import type { BotConfig } from "./config.ts";

/** モデルへの指示を並べる。変わりにくいものから置くので、前の回と同じ初めの部分は、モデルの側で使い回せる。 */
export function systemPromptOf({ bot, tools, schedules, files, memory, missing = [], channel = null }: {
  bot: BotConfig;
  /** 道具の使い方。 */
  tools: string;
  /** 予定の扱い。 */
  schedules: string;
  /** 会話に付いたファイルの扱い。 */
  files: string;
  /** 覚えていること。 */
  memory: string;
  /** この回に使えない道具の名前。 */
  missing?: string[];
  /** チャンネルの会話なら、その説明。 */
  channel?: string | null;
}): string {
  return [
    bot.systemPrompt,
    tools,
    schedules,
    files,
    memory,
    missing.length === 0 ? "" : `この回は、次の道具を使えません: ${missing.join("、")}。使ったふりをせず、必要なら使えないと書いてください。`,
    channel ?? "",
  ].filter((text) => text !== "").join("\n\n");
}
