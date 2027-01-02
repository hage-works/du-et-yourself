import { getLogger } from "@logtape/logtape";
import type { Changes, Snapshot } from "../views.ts";
import { FIRST_POSITION, type Change, type RedisStore } from "../redis/store.ts";

const log = getLogger(["du-et-yourself", "core", "http"]);

/** 一覧に出す会話の数。これより古い会話も、URL を直接開けば見られる。 */
const MAX_THREADS = 500;
/** 接続を保つ合図を送り、知らせを取りこぼしていないか見に行く間隔。 */
const PING_MS = 15_000;

/**
 * 変化を、起きた順に通し番号を付けて流す（Server-Sent Events）。
 * 通し番号は Redis の列の ID なので、どの Pod につないでも同じ順になる。
 * after に最後に受け取った番号を付けてつなぎ直すと、続きから流す。続きを出せなければ、いまの全体から流し直す。
 * stillAllowed が偽になったら（ログアウトなど）、つないだままの相手にも流すのをやめる。
 */
export function changesResponse(
  store: RedisStore, after: string | null, signal: AbortSignal, stillAllowed: () => Promise<boolean> = async () => true,
): Response {
  const encoder = new TextEncoder();
  let position = after !== null && /^\d+-\d+$/.test(after) ? after : null;
  let finish = () => {};

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let sending = false;
      let again = false;
      let unsubscribe = async () => {};

      const write = (text: string) => { if (!closed) controller.enqueue(encoder.encode(text)); };
      const sendEvent = (type: string, id: string, data: Snapshot | Changes) =>
        write(`event: ${type}\nid: ${id}\ndata: ${JSON.stringify(data)}\n\n`);

      const sendNew = async () => {
        while (!closed) {
          const next = position === null ? null : await store.changesAfter(position);
          if (next === null) {
            // 先に位置を取る。後から取ると、読んでいる間の変化を見落とす。
            position = await store.lastPosition();
            sendEvent("snapshot", position, await takeSnapshot(store));
            if (position === FIRST_POSITION) return;
          } else {
            if (next.changes.length === 0) return;
            position = next.position;
            sendEvent("changes", position, await resolveChanges(store, next.changes));
          }
        }
      };
      const wake = async () => {
        again = true;
        if (sending) return;
        sending = true;
        try {
          while (again && !closed) {
            again = false;
            await sendNew();
          }
        } catch (error) {
          log.error("画面へ変化を送れませんでした", { error });
          finish();
        } finally {
          sending = false;
        }
      };

      const sendPing = () => write("event: ping\ndata: {}\n\n");
      const ping = setInterval(() => {
        sendPing();
        void wake();
        stillAllowed().then((allowed) => { if (!allowed) finish(); }, () => finish());
      }, PING_MS);
      finish = () => {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        void unsubscribe().catch(() => {});
        try { controller.close(); } catch { /* 相手が先に閉じた */ }
      };
      signal.addEventListener("abort", finish, { once: true });
      const off = await store.subscribe("changes", () => void wake());
      if (closed) return void off();
      unsubscribe = off;
      // 流すものがまだなくても、つながったことが画面に分かるようにする。
      sendPing();
      void wake();
    },
    cancel() { finish(); },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function takeSnapshot(store: RedisStore): Promise<Snapshot> {
  const threads = await store.viewThreads(await store.recentThreadIds(MAX_THREADS));
  const active = threads.filter((thread) => thread.state === "running" || thread.state === "stopping");
  const now = Date.now();
  const asking = threads.filter(({ waitingUntil }) => waitingUntil !== null && waitingUntil > now);
  const [channels, waiting, drafts] = await Promise.all([
    store.listChannels(),
    Promise.all(asking.map(({ id }) => store.waitingStep(id))),
    store.viewDrafts(active.map(({ id }) => id)),
  ]);
  return { channels, threads, waiting: waiting.filter((step) => step !== null), drafts };
}

async function resolveChanges(store: RedisStore, changes: Change[]): Promise<Changes> {
  const idsOf = (type: "channels" | "threads" | "messages" | "steps") =>
    [...new Set(changes.flatMap((change) => (change.type === type ? [change.id] : [])))];
  const [channels, messages, steps, threads] = await Promise.all([
    store.viewChannels(idsOf("channels")),
    store.viewMessages(idsOf("messages")), store.viewSteps(idsOf("steps")), store.viewThreads(idsOf("threads")),
  ]);
  const texts = changes.flatMap((change) => {
    if (change.type !== "text") return [];
    const { type: _type, ...delta } = change;
    return [delta];
  });
  return { channels, texts, messages, steps, threads };
}
