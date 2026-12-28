import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { getLogger } from "@logtape/logtape";
import { parseConfig } from "@du-et-yourself/core/config";
import { Flusher, restoreIfEmpty } from "@du-et-yourself/core/flusher";
import type { PluginContext } from "@du-et-yourself/core/ports";
import { Worker } from "@du-et-yourself/core/worker";
import { createApp } from "@du-et-yourself/core/http/app";
import { RedisStore } from "@du-et-yourself/core/redis/store";
import { configureLogging, hideInLogs } from "./logging.ts";
import { createBackingStore, createModels } from "./plugins.ts";

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`環境変数 ${name} を設定してください`);
  return value;
}

configureLogging(process.env.LOG_LEVEL ?? "info");
const log = getLogger(["du-et-yourself", "orchestrator"]);
process.on("uncaughtException", (error) => {
  log.fatal("続けられないので終わります", { error });
  process.exit(1);
});

const config = parseConfig(await readFile(env("CONFIG_PATH", "config.yaml"), "utf8"));
const port = Number(env("PORT", "8080"));
const redisUrl = env("REDIS_URL", "redis://127.0.0.1:6379");
hideInLogs(URL.parse(redisUrl)?.password);
const store = await RedisStore.connect(redisUrl);
const context: PluginContext = {
  // プラグインが環境変数から受け取るのは秘密の値なので、ログに出さない。
  env: (name) => {
    const value = env(name);
    hideInLogs(value);
    return value;
  },
  timeZone: config.timeZone, sessions: store,
};
const backing = createBackingStore(config, context);
if (backing) {
  const restored = await restoreIfEmpty(store, backing);
  if (restored > 0) log.info("本体から記録を読み戻しました", { records: restored });
}
const worker = new Worker(store, config, createModels(config, context));
const flusher = backing && new Flusher(store, backing);
const handle = createApp({
  store,
  config,
  allowedHosts: env("ALLOWED_HOSTS", `localhost:${port},127.0.0.1:${port}`).split(","),
});

const server = createServer(async (incoming, outgoing) => {
  const abort = new AbortController();
  outgoing.on("close", () => abort.abort());
  try {
    const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
    const request = new Request(`http://${incoming.headers.host ?? "unknown"}${incoming.url ?? "/"}`, {
      method: incoming.method ?? "GET",
      headers: Object.entries(incoming.headersDistinct).flatMap(([name, values]) => (values ?? []).map((v): [string, string] => [name, v])),
      signal: abort.signal,
      ...(hasBody && { body: Readable.toWeb(incoming) as BodyInit, duplex: "half" }),
    });
    const response = await handle(request);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) await pipeline(Readable.fromWeb(response.body as ReadableStream), outgoing);
    else outgoing.end();
  } catch (error) {
    if (!abort.signal.aborted) log.error("返事を送れませんでした", { error });
    if (outgoing.headersSent) outgoing.destroy();
    else outgoing.writeHead(400).end();
  }
});

await worker.start();
flusher?.start();
server.listen(port, () => log.info("Orchestrator を始めました", { port }));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info("止める合図を受けました。途中のタスクを終えてから終わります");
  server.close();
  server.closeAllConnections();
  await worker.drain();
  await flusher?.stop();
  await store.close();
  log.info("終わりました");
}
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void shutdown());
