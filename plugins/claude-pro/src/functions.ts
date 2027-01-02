import { createSdkMcpServer, tool, type Options } from "@anthropic-ai/claude-agent-sdk";
import type { ModelRequest } from "@du-et-yourself/core/ports";

const SERVER = "du";

/** 中心の道具を使って作業する間に、モデルを呼び直せる回数。中心も道具の回数を数えるので、これは止まらないときの備え。 */
const MAX_TURNS = 200;

/** 中心の道具を、Claude Code に MCP のツールとして渡す。動かすのは、このプロセスの中の callTool。 */
export function functionOptions({ functions, callTool }: ModelRequest): Options {
  return {
    mcpServers: {
      [SERVER]: createSdkMcpServer({
        name: SERVER,
        // 探さなくても、初めからすべての道具が見えるようにする。
        alwaysLoad: true,
        tools: functions.map(({ name, description, input }) =>
          tool(name, description, input.shape, async (value) => ({ content: [{ type: "text", text: (await callTool(name, value)).text }] }))),
      }),
    },
    allowedTools: functions.map(({ name }) => `mcp__${SERVER}__${name}`),
    // ここに書いていないツールは、尋ねずに断る。利用者の許可は、中心が尋ねる。
    permissionMode: "dontAsk",
    maxTurns: MAX_TURNS,
  };
}
