import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ModelFile } from "@du-et-yourself/core/ports";

type Content = SDKUserMessage["message"]["content"];

/** 発言と、一緒に見せるファイル。どれがどの名前のものかが分かるように、前に名前を書く。 */
export function contentOf(text: string, files: readonly ModelFile[] = []): Content {
  if (files.length === 0) return text;
  return [
    ...files.flatMap(({ name, kind, type, data }) => [
      { type: "text" as const, text: `会話に付いたファイル「${name}」:` },
      kind === "pdf"
        ? { type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data } }
        : { type: "image" as const, source: { type: "base64" as const, media_type: type as "image/png", data } },
    ]),
    ...(text === "" ? [] : [{ type: "text" as const, text }]),
  ];
}

/** Claude Code に渡す利用者の発言。初めの 1 つの後も、答えの途中で足せる。close するまで、Claude Code は次を待つ。 */
export class Input implements AsyncIterable<SDKUserMessage> {
  private readonly waiting: { content: Content; priority: "now" | "next" }[];
  private wake = () => {};
  private closed = false;

  constructor(first: Content) {
    this.waiting = [{ content: first, priority: "next" }];
  }

  /** next は、進めている番の中で、道具の結果と一緒に渡す。now は、進めている番を切り上げて渡す。 */
  readonly say = (content: Content, priority: "now" | "next" = "next"): void => {
    this.waiting.push({ content, priority });
    this.wake();
  };

  close(): void {
    this.closed = true;
    this.wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      for (const { content, priority } of this.waiting.splice(0)) {
        yield { type: "user", message: { role: "user", content }, parent_tool_use_id: null, priority };
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }
}
