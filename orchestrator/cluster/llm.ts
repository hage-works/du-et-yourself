import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

/**
 * クラスタでの確かめに使う、家の LLM の代わり。
 * 「$ コマンド」と言われたら、作業環境でそのまま動かし、返ってきた文をそのまま答える。
 */
createServer(async (request, response) => {
  if (request.url === "/health") return response.end("{}");
  const { messages } = JSON.parse((await request.toArray()).join("")) as { messages: { role: string; content: string }[] };
  const last = messages.at(-1)!;
  const command = last.role === "user" ? /^\$ ([^]*)$/m.exec(last.content)?.[1] : undefined;
  const delta = command === undefined
    ? { content: last.role === "tool" ? last.content : "はい" }
    : { tool_calls: [{ index: 0, id: randomUUID(), function: { name: "shell", arguments: JSON.stringify({ command }) } }] };
  response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] })}\n\n`);
}).listen(8080);
