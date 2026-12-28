import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { parseConfig, type Config } from "./core/config.ts";
import { Flusher, restoreIfEmpty } from "./core/flusher.ts";
import type { BackingStore, ModelPlugin } from "./core/ports.ts";
import { Worker } from "./core/worker.ts";
import { createApp } from "./http/app.ts";
import { claudePro } from "./plugins/claude/plugin.ts";
import { RedisSessionStore } from "./plugins/claude/session-store.ts";
import { GoogleClient } from "./plugins/sheets/google.ts";
import { sheets } from "./plugins/sheets/plugin.ts";
import { RedisStore } from "./redis/store.ts";

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`環境変数 ${name} を設定してください`);
  return value;
}

function createModels(config: Config, store: RedisStore): Map<string, ModelPlugin> {
  return new Map(
    Object.entries(config.models).map(([name, model]) => {
      switch (model.plugin) {
        case "claude-pro":
          return [name, claudePro({ oauthToken: env("CLAUDE_CODE_OAUTH_TOKEN"), sessions: new RedisSessionStore(store) })];
      }
    }),
  );
}

function createBackingStore(config: Config): BackingStore | null {
  switch (config.store.plugin) {
    case "none":
      return null;
    case "sheets":
      return sheets({
        google: new GoogleClient({
          clientId: env("GOOGLE_CLIENT_ID"),
          clientSecret: env("GOOGLE_CLIENT_SECRET"),
          refreshToken: env("GOOGLE_REFRESH_TOKEN"),
        }),
        titlePrefix: config.store.titlePrefix,
        signingKey: env("RECORD_SIGNING_KEY"),
        timeZone: config.timeZone,
      });
  }
}

const config = parseConfig(await readFile(env("CONFIG_PATH", "config.yaml"), "utf8"));
const port = Number(env("PORT", "8080"));
const store = await RedisStore.connect(env("REDIS_URL", "redis://127.0.0.1:6379"));
const backing = createBackingStore(config);
if (backing) {
  const restored = await restoreIfEmpty(store, backing);
  if (restored > 0) console.log(`本体から ${restored} 件を読み戻しました`);
}
const worker = new Worker(store, config, createModels(config, store));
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
    if (!abort.signal.aborted) console.error("http:", error);
    if (outgoing.headersSent) outgoing.destroy();
    else outgoing.writeHead(400).end();
  }
});

await worker.start();
flusher?.start();
server.listen(port, () => console.log(`Orchestrator を ${port} 番で始めました`));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  await worker.drain();
  await flusher?.stop();
  await store.close();
}
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void shutdown());
