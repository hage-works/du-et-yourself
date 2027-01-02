import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

/** Claude Code に渡す利用者の発言。初めの 1 つの後も、答えの途中で足せる。close するまで、Claude Code は次を待つ。 */
export class Input implements AsyncIterable<SDKUserMessage> {
  private readonly waiting: string[];
  private wake = () => {};
  private closed = false;

  constructor(first: string) {
    this.waiting = [first];
  }

  readonly say = (text: string): void => {
    this.waiting.push(text);
    this.wake();
  };

  close(): void {
    this.closed = true;
    this.wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      for (const content of this.waiting.splice(0)) {
        yield { type: "user", message: { role: "user", content }, parent_tool_use_id: null, priority: "next" };
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }
}
