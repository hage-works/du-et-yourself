import { createSdkMcpServer, tool, type Options } from "@anthropic-ai/claude-agent-sdk";
import type { ModelFile, ModelRequest } from "@du-et-yourself/core/ports";
import { contentOf, type Input } from "./input.ts";

const SERVER = "du";

/** 中心の道具を使って作業する間に、モデルを呼び直せる回数。中心も道具の回数を数えるので、これは止まらないときの備え。 */
const MAX_TURNS = 200;

/** 中心の道具を、Claude Code に MCP のツールとして渡す。動かすのは、このプロセスの中の callTool。 */
export function functionOptions({ functions, callTool, incoming }: ModelRequest, messages: Input, know: (files: readonly ModelFile[]) => void): Options {
  return {
    mcpServers: {
      [SERVER]: createSdkMcpServer({
        name: SERVER,
        // 探さなくても、初めからすべての道具が見えるようにする。
        alwaysLoad: true,
        tools: functions.map(({ name, description, input }) =>
          tool(name, description, input.shape, async (value) => {
            const { text, files = [] } = await callTool(name, value);
            know(files);
            // Claude Code は、道具の結果に入れた PDF も、途中で足した発言の PDF も、モデルに渡さない。いまの番を切り上げて、次の発言として渡す。
            const papers = files.filter(({ kind }) => kind === "pdf");
            if (papers.length > 0) {
              messages.say(contentOf(`これは ${name} で読もうとしたものです。元の指示の続きをしてください。`, papers), "now");
              return { content: [{ type: "text", text }] };
            }
            // 結果より先に渡す。後から渡すと、モデルが答えを終えた後に届くことがある。
            const said = await incoming?.();
            if (said) {
              know(said.files);
              messages.say(contentOf(said.text, said.files));
            }
            return { content: [{ type: "text", text }, ...files.map(({ type, data }) => ({ type: "image" as const, data, mimeType: type }))] };
          })),
      }),
    },
    allowedTools: functions.map(({ name }) => `mcp__${SERVER}__${name}`),
    // ここに書いていないツールは、尋ねずに断る。利用者の許可は、中心が尋ねる。
    permissionMode: "dontAsk",
    maxTurns: MAX_TURNS,
  };
}
