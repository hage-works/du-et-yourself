import { readFile } from "node:fs/promises";
import { getLogger } from "@logtape/logtape";
import { parseConfig } from "@du-et-yourself/core/config";
import { Flusher, restoreIfEmpty } from "@du-et-yourself/core/flusher";
import { Files } from "@du-et-yourself/core/files";
import type { PluginContext } from "@du-et-yourself/core/ports";
import { ModelCatalog } from "@du-et-yourself/core/models";
import { Notices } from "@du-et-yourself/core/notices";
import { checkTimeZone } from "@du-et-yourself/core/time";
import { Rounds } from "@du-et-yourself/core/rounds";
import { Toolbox } from "@du-et-yourself/core/tools";
import { Worker } from "@du-et-yourself/core/worker";
import { createApp } from "@du-et-yourself/core/http/app";
import { createNodeServer } from "@du-et-yourself/core/http/node";
import { loadSite } from "@du-et-yourself/core/http/site";
import { RedisStore } from "@du-et-yourself/core/redis/store";
import { configureLogging, hideInLogs } from "./logging.ts";
import { createAuth, createBackingStore, createModels, createNotifiers, createTools } from "./plugins.ts";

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

checkTimeZone(process.env.TZ);
const config = parseConfig(await readFile(env("CONFIG_PATH", "config.yaml"), "utf8"));
const port = Number(env("PORT", "8080"));
const redisUrl = env("REDIS_URL", "redis://127.0.0.1:6379");
hideInLogs(URL.parse(redisUrl)?.password);
const store = await RedisStore.connect(redisUrl);
const files = new Files(store, config.files);
const context: PluginContext = {
  // プラグインが環境変数から受け取るのは秘密の値なので、ログに出さない。
  env: (name) => {
    const value = env(name);
    hideInLogs(value);
    return value;
  },
  sessions: store,
  shared: store.shared,
  file: (id) => files.forModel(id),
  busy: async (threadId) => ((await store.viewThreads([threadId]))[0]?.state ?? "idle") !== "idle",
};
const auth = createAuth(config, context);
if (!auth) log.warning("ログインなしで開く設定です。つながる人はだれでも、会話を読み、Bot に指示できます");
const backing = createBackingStore(config, context);
if (backing) {
  const restored = await restoreIfEmpty(store, backing);
  if (restored > 0) log.info("本体から記録を読み戻しました", { records: restored });
}
const plugins = createModels(config, context);
const toolbox = new Toolbox(config, createTools(config, context));
const models = new ModelCatalog(store, config, plugins, toolbox.standIns());
const worker = new Worker(store, config, plugins, {}, models, toolbox, files);
const rounds = new Rounds(store, config, toolbox, {}, files);
const notices = new Notices(store, config, createNotifiers(config, context));
const flusher = backing && new Flusher(store, backing);
const siteDirectory = process.env.SITE_DIR;
const handle = createApp({
  store,
  config,
  auth,
  models,
  plugins,
  files,
  toolbox,
  ...(siteDirectory && { site: await loadSite(siteDirectory) }),
  allowedHosts: env("ALLOWED_HOSTS", `localhost:${port},127.0.0.1:${port}`).split(","),
});

const server = createNodeServer(handle);

await worker.start();
rounds.start();
notices.start();
flusher?.start();
server.listen(port, () => log.info("Orchestrator を始めました", { port, timeZone: Temporal.Now.timeZoneId() }));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info("止める合図を受けました。途中のタスクを終えてから終わります");
  server.close();
  server.closeAllConnections();
  await rounds.stop();
  await worker.drain();
  await notices.stop();
  await flusher?.stop();
  await store.close();
  log.info("終わりました");
}
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void shutdown());
