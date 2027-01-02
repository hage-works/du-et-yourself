import type { ModelFile, PluginContext } from "@du-et-yourself/core/ports";
import type { ChatMessage, ContentPart } from "./chat.ts";

const MARK = "dey-file:";

/** 発言と、一緒に見せる画像。中身は会話に残さず、どのファイルかの印だけを書く。 */
export function contentOf(text: string, files: readonly ModelFile[] = []): string | ContentPart[] {
  const images = files.filter(({ kind }) => kind === "image");
  if (images.length === 0) return text;
  return [
    ...images.flatMap(({ id, name }): ContentPart[] => [
      { type: "text", text: `ファイル「${name}」:` }, { type: "image_url", image_url: { url: `${MARK}${id}` } },
    ]),
    ...(text === "" ? [] : [{ type: "text" as const, text }]),
  ];
}

/** 送る直前に、印を中身に置き換える。もうないものと、モデルが見られないものは、そう書く。画像を渡すと、見られないモデルは要求ごと断る。 */
export async function withImages(messages: ChatMessage[], file: PluginContext["file"]): Promise<ChatMessage[]> {
  return Promise.all(messages.map(async (message): Promise<ChatMessage> => {
    if (message.role !== "user" || typeof message.content === "string") return message;
    return { ...message, content: await Promise.all(message.content.map(async (part): Promise<ContentPart> => {
      if (part.type === "text") return part;
      const found = await file(part.image_url.url.slice(MARK.length));
      return found ? { type: "image_url", image_url: { url: `data:${found.type};base64,${found.data}` } } : { type: "text", text: "（この画像は、いまは見られません。作業環境のファイルなら、読み直せば見られます）" };
    })) };
  }));
}
