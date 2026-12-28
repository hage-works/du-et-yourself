import { getLogger } from "@logtape/logtape";
import type { Config } from "../config.ts";
import { ID_PATTERN, newId } from "../id.ts";
import type { Message, NewRecord, Thread } from "../records.ts";
import { NotDurableError, type RedisStore } from "../redis/store.ts";

const log = getLogger(["du-et-yourself", "core", "http"]);

export type AppOptions = {
  store: RedisStore;
  config: Config;
  /** 画面を開くときに使う名前。これ以外の Host と Origin は断る。 */
  allowedHosts: string[];
  /** Redis のメモリがこの割合を超えたら、新しい指示を断る。 */
  maxMemoryUse?: number;
};

const MAX_TEXT = 100_000;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/** 標準の Request を受けて Response を返す。実行環境の HTTP サーバーには依存しない。 */
export function createApp({ store, config, allowedHosts, maxMemoryUse = 0.9 }: AppOptions) {
  return async function handle(request: Request): Promise<Response> {
    try {
      const response = await route(request);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.headers.set(name, value);
      return response;
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      if (error instanceof NotDurableError) return json({ error: error.message }, 503);
      log.error("要求の処理に失敗しました", { method: request.method, path: new URL(request.url).pathname, error });
      return json({ error: "処理に失敗しました" }, 500);
    }
  };

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    // kubelet は Pod の IP で呼ぶので、Host を確かめる前に答える。
    if (url.pathname === "/healthz") return new Response("ok");
    checkOrigin(request, url);

    const [api, resource, id, action, ...rest] = url.pathname.split("/").slice(1);
    if (api !== "api" || rest.length > 0) throw new HttpError(404, "見つかりません");
    if (id === undefined) {
      if (resource === "bots" && method === "GET") return json(config.bots.map(({ id, name }) => ({ id, name })));
      if (resource === "status" && method === "GET") return json(await status());
      if (resource === "threads" && method === "GET") return json(await listThreads());
      if (resource === "threads" && method === "POST") return json(await createThread(await body(request)), 201);
    } else if (resource === "threads") {
      if (!ID_PATTERN.test(id)) throw new HttpError(404, "見つかりません");
      const thread = await store.get("threads", id);
      if (!thread) throw new HttpError(404, "会話が見つかりません");
      if (action === undefined && method === "GET") return json(await showThread(id, thread));
      if (action === "messages" && method === "POST") return json(await addMessage(id, await body(request)), 202);
      if (action === "stop" && method === "POST") return json({ stopped: await stop(id) });
      if (action === "events" && method === "GET") return events(id, request);
    }
    throw new HttpError(404, "見つかりません");
  }

  /** ほかのサイトを開いたブラウザから操作されるのを防ぐ。 */
  function checkOrigin(request: Request, url: URL): void {
    if (!allowedHosts.includes(url.host)) throw new HttpError(403, `${url.host} からは開けません`);
    const origin = request.headers.get("origin");
    if (origin !== null && (!URL.canParse(origin) || new URL(origin).host !== url.host)) {
      throw new HttpError(403, "ほかのサイトからは操作できません");
    }
    if (request.method === "POST" && !request.headers.get("content-type")?.startsWith("application/json")) {
      throw new HttpError(415, "JSON で送ってください");
    }
  }

  async function status() {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: config.timeZone }).format(new Date());
    const [backlog, memoryUse, runs] = await Promise.all([
      store.backlog(),
      store.memoryUse(),
      Promise.all(
        Object.entries(config.models).map(async ([name, model]) => ({
          name, used: await store.runsOn(day, name), limit: model.maxRunsPerDay,
        })),
      ),
    ]);
    return { store: config.store.plugin, backlog, memoryUse, runs };
  }

  async function listThreads() {
    return (await store.listThreads()).map(({ id, data }) => threadView(id, data));
  }

  async function showThread(id: string, thread: Thread) {
    // 先に位置を取る。後から取ると、間に届いた途中経過を見落とす。
    const lastEventId = await store.lastEventId(id);
    const [messages, active] = await Promise.all([store.listMessages(id), store.isActive(id)]);
    return { ...threadView(id, thread), active, lastEventId, messages: messages.map(({ id, data }) => ({ id, ...data })) };
  }

  /** 最初の指示と一緒に会話を作る。ここより後に会話の記録を書くのは、タスクを取った Pod だけ。 */
  async function createThread(input: Record<string, unknown>) {
    const bot = config.bots.find((candidate) => candidate.id === input.botId);
    if (!bot) throw new HttpError(400, "Bot が見つかりません");
    const { id: messageId, text } = instruction(input);
    const now = Date.now();
    const threadId = newId(now);
    const title = text.trim().split("\n")[0]!.slice(0, 60);
    const thread: Thread = { botId: bot.id, title, createdAt: now, updatedAt: now };
    const accepted = await submit(threadId, messageId, text, [{ table: "threads", id: threadId, data: thread }]);
    // 同じ指示の再送なら、前に作った会話を返す。
    return { id: accepted ? threadId : (await store.get("messages", messageId))?.threadId };
  }

  async function addMessage(threadId: string, input: Record<string, unknown>) {
    const { id, text } = instruction(input);
    await submit(threadId, id, text, []);
    return { id };
  }

  async function submit(threadId: string, messageId: string, text: string, extra: NewRecord[]): Promise<boolean> {
    if (((await store.memoryUse()) ?? 0) > maxMemoryUse) {
      throw new HttpError(503, "Redis の空き容量が少ないので、新しい指示を受け付けていません");
    }
    const message: Message = { threadId, role: "user", text, createdAt: Date.now() };
    const accepted = await store.submit(threadId, messageId, [...extra, { table: "messages", id: messageId, data: message }]);
    if (accepted) await store.publishEvent(threadId, { type: "changed" });
    // 受け付けたと答えるのは、Redis のディスクに残ったと確かめてから。
    await store.confirmDurable();
    return accepted;
  }

  async function stop(threadId: string) {
    const stopped = await store.stop(threadId);
    await store.publishEvent(threadId, { type: "changed" });
    return stopped;
  }

  /** 途中経過を流す。切れたら、ブラウザが最後に受け取った位置を付けてつなぎ直す。どの Pod につながってもよい。 */
  function events(threadId: string, request: Request): Response {
    const requested = request.headers.get("last-event-id") ?? new URL(request.url).searchParams.get("after") ?? "";
    let lastId = /^\d+-\d+$/.test(requested) ? requested : "0-0";
    const encoder = new TextEncoder();
    let close = () => {};
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let sending = Promise.resolve();
        let closed = false;
        const send = () => {
          sending = sending.then(async () => {
            if (closed) return;
            for (const { id, event } of await store.eventsAfter(threadId, lastId)) {
              if (closed) return;
              controller.enqueue(encoder.encode(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`));
              lastId = id;
            }
          }).catch((error) => {
            log.error("途中経過を送れませんでした", { threadId, error });
            finish();
          });
        };
        const ping = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), 15_000);
        let unsubscribe = async () => {};
        const finish = () => {
          if (closed) return;
          closed = true;
          clearInterval(ping);
          void unsubscribe().catch(() => {});
          try { controller.close(); } catch { /* 相手が先に閉じた */ }
        };
        close = finish;
        request.signal.addEventListener("abort", finish, { once: true });
        const off = await store.subscribe("events", (changed) => { if (changed === threadId) send(); });
        if (closed) return void off();
        unsubscribe = off;
        send();
      },
      cancel() { close(); },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }
}

function threadView(id: string, thread: Thread) {
  const { botId, title, createdAt, updatedAt } = thread;
  return { id, botId, title, createdAt, updatedAt };
}

/** id はブラウザが付ける。同じ id の指示は、何度届いても 1 回だけ受け付ける。 */
function instruction({ id, text }: Record<string, unknown>): { id: string; text: string } {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) throw new HttpError(400, "id に UUID を入れてください");
  if (typeof text !== "string" || text.trim() === "") throw new HttpError(400, "指示を書いてください");
  if (text.length > MAX_TEXT) throw new HttpError(413, `指示は ${MAX_TEXT} 文字までです`);
  return { id, text };
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const value: unknown = await request.json().catch(() => null);
  if (typeof value !== "object" || value === null) throw new HttpError(400, "JSON の形が正しくありません");
  return value as Record<string, unknown>;
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: SECURITY_HEADERS });
}
