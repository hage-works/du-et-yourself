import { getLogger } from "@logtape/logtape";
import { mayRead, type Config } from "../config.ts";
import { FileError, Files, MAX_FILES, sizeText } from "../files.ts";
import { noticeProblems, setViewing } from "../notices.ts";
import type { AuthPlugin, ModelPlugin } from "../ports.ts";
import { resolve, usual } from "../options.ts";
import { readQuotas } from "../quotas.ts";
import { ID_PATTERN, newId } from "../id.ts";
import { forgotten, looksSecret, MAX_MEMORY_TEXT, MAX_MEMORY_TOPIC, personOf, tooLong } from "../memory.ts";
import { EFFORTS, type ApprovalRequest, type Channel, type Memory, type Message, type ModelChoice, type NewRecord, type Schedule, type TaskStep, type Thread, type User, type Watch } from "../records.ts";
import type { ModelCatalog } from "../models.ts";
import { today } from "../time.ts";
import type { Toolbox } from "../tools.ts";
import type { BotView, ChannelView, FileLimitsView, MemoryView, ScheduleView, Status, ThreadDetail, ThreadView, WatchView } from "../views.ts";
import { NotDurableError, type RecordVersion, type RedisStore } from "../redis/store.ts";
import { newChannel } from "../channels.ts";
import { cancelled } from "../schedules.ts";
import { describeWhen, nextAfter } from "../when.ts";
import { stopThread } from "../stop.ts";
import { changesResponse } from "./changes.ts";
import type { Site } from "./site.ts";

const log = getLogger(["du-et-yourself", "core", "http"]);

export type AppOptions = {
  store: RedisStore;
  config: Config;
  /** 画面を開くときに使う名前。これ以外の Host と Origin は断る。 */
  allowedHosts: string[];
  /** 開いた人がだれかを確かめる。null なら、つながる人はだれでも開ける。 */
  auth: AuthPlugin | null;
  /** モデルを選ぶための材料。 */
  models: ModelCatalog;
  /** Redis のメモリがこの割合を超えたら、新しい指示を断る。 */
  maxMemoryUse?: number;
  /** 会話に付けるファイル。 */
  files?: Files;
  /** Bot が持つ道具。付けたファイルを開けるかを、画面に伝える。 */
  toolbox?: Toolbox;
  /** 枠の残りを聞くモデルのプラグイン。設定の models の名前から引く。 */
  plugins?: ReadonlyMap<string, ModelPlugin>;
  /** 書き出した画面。なければ /api だけを出す。 */
  site?: Site;
};

const MAX_TEXT = 100_000;
/** 覚えることを 1 度に足せる数。 */
const MAX_ADDED = 100;
/** チャンネルの目的と決まり。毎回モデルに渡すので、長くしすぎない。 */
const MAX_TOPIC = 4_000;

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
export function createApp({ store, config, allowedHosts, auth, models, maxMemoryUse = 0.9, plugins = new Map(), files = new Files(store), toolbox, site }: AppOptions) {
  return async function handle(request: Request): Promise<Response> {
    try {
      const response = await route(request);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        if (!response.headers.has(name)) response.headers.set(name, value);
      }
      return response;
    } catch (error) {
      if (error instanceof HttpError || error instanceof FileError) return json({ error: error.message }, error.status);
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
    if (url.pathname.startsWith("/auth/")) {
      const answer = await auth?.handle(request);
      if (answer) return answer;
      throw new HttpError(404, "見つかりません");
    }

    const [api, resource, id, action, ...rest] = url.pathname.split("/").slice(1);
    // ここから下は、ログインした人にだけ返す。画面のファイルも例外にしない。
    const user = auth ? await auth.authenticate(request) : null;
    if (auth && !user) {
      if (api !== "api" && (method === "GET" || method === "HEAD")) return auth.challenge(request);
      throw new HttpError(401, "ログインしてください");
    }
    if (api === "api" && method === "POST" && !request.headers.get("content-type")?.startsWith("application/json")) {
      throw new HttpError(415, "JSON で送ってください");
    }
    if (api !== "api") {
      const file = method === "GET" || method === "HEAD" ? site?.(request, url.pathname) : null;
      if (file) return file;
      throw new HttpError(404, "見つかりません");
    }
    if (rest.length > 0) throw new HttpError(404, "見つかりません");
    if (id === undefined) {
      if (resource === "bots" && method === "GET") return json(bots());
      if (resource === "models" && method === "GET") return json(await models.list());
      if (resource === "status" && method === "GET") return json(await status(user));
      if (resource === "files" && method === "GET") {
        return json({ maxFileBytes: files.limits.maxFileBytes, maxFiles: MAX_FILES, keepDays: files.limits.keepDays } satisfies FileLimitsView);
      }
      if (resource === "changes" && method === "GET") {
        return changesResponse(
          store, request.headers.get("last-event-id") ?? url.searchParams.get("after"), request.signal,
          async () => !auth || (await auth.authenticate(request)) !== null,
        );
      }
      if (resource === "threads" && method === "POST") return json(await createThread(await body(request), user), 201);
      if (resource === "channels" && method === "POST") return json(await createChannel(await body(request), user), 201);
      if (resource === "memories" && method === "GET") return json(await memories(url.searchParams.get("channel"), user));
      if (resource === "memories" && method === "POST") return json(await remember(await body(request), user), 201);
      if (resource === "schedules" && method === "GET") return json((await store.listSchedules(personOf(user))).map(scheduleView));
      if (resource === "watches" && method === "GET") return json((await store.listWatches(personOf(user))).map(({ id, data }): WatchView => ({ id, ...data })));
    } else if (resource === "channels") {
      const channel = ID_PATTERN.test(id) ? await store.get("channels", id) : null;
      if (!channel) throw new HttpError(404, "チャンネルが見つかりません");
      if (action === undefined && method === "POST") return json(await updateChannel(id, channel, await body(request)));
      if (action === "threads" && method === "POST") return json(await createThread(await body(request), user, { channelId: id, botId: channel.workBotId }), 201);
    } else if (resource === "threads") {
      if (!ID_PATTERN.test(id)) throw new HttpError(404, "見つかりません");
      const [thread] = await store.viewThreads([id]);
      if (!thread) throw new HttpError(404, "会話が見つかりません");
      if (action === undefined && method === "GET") return json(await showThread(thread));
      if (action === "messages" && method === "POST") return json(await addMessage(id, await body(request), user), 202);
      if (action === "stop" && method === "POST") return json({ thread: await stop(id, user) });
      if (action === "viewing" && method === "POST") {
        const on = (await body(request)).on === true;
        await setViewing(store.shared, personOf(user), id, on);
        return json({ on });
      }
    } else if (resource === "memories") {
      const memory = ID_PATTERN.test(id) ? await store.get("memories", id) : null;
      // 人の範囲のものは、ほかの人には見せず、あるかどうかも教えない。
      if (!memory || memory.forgottenAt !== undefined || (memory.scope === "person" && memory.owner !== personOf(user))) throw new HttpError(404, "覚えていることが見つかりません");
      if (action === undefined && method === "POST") return json(await changeMemory(id, memory, await body(request)));
      if (action === "forget" && method === "POST") return json(await forget(id, memory));
    } else if (resource === "schedules" || resource === "watches") {
      const found = ID_PATTERN.test(id) ? await store.getVersioned(resource, id) : null;
      if (!found || found.data.state === "ended" || found.data.owner !== personOf(user)) throw new HttpError(404, "予定か見張りが見つかりません。もう終わったのかもしれません");
      if (method === "POST" && action !== undefined) {
        return json(found.table === "schedules" ? await changeSchedule(found as RecordVersion & { data: Schedule }, action) : await endWatch(found as RecordVersion & { data: Watch }, action));
      }
    } else if (resource === "files") {
      if (!ID_PATTERN.test(id)) throw new HttpError(404, "ファイルが見つかりません");
      const owner = personOf(user);
      if (method === "PUT" && action === undefined) {
        await checkRoom();
        return json(await files.add(id, url.searchParams.get("name") ?? "", owner, await bytesOf(request, files.limits.maxFileBytes)), 201);
      }
      if (method === "PUT" && action === "view") return json(await files.addView(id, owner, await bytesOf(request, files.limits.maxFileBytes)));
      const file = await store.get("files", id);
      // まだ会話に付いていないものは、ほかの人には見せず、あるかどうかも教えない。
      if (!file || file.state === "gone" || (file.state === "new" && file.owner !== owner)) throw new HttpError(404, "ファイルがありません。消されたか、置いておく期限が過ぎました");
      if (method === "HEAD" && action === undefined) return new Response(null);
      if (method === "GET" && (action === undefined || action === "view")) return await download(request, id, action === "view");
      if (method === "POST" && action === "remove") {
        await files.remove(id, file);
        await store.confirmDurable();
        log.info("ファイルを消しました", { fileId: id, userId: user?.id });
        return json({ id });
      }
    } else if (resource === "steps") {
      if (!ID_PATTERN.test(id)) throw new HttpError(404, "見つかりません");
      if (action === "output" && method === "GET") return json({ output: await store.stepOutput(id) });
      if (action === "decision" && method === "POST") return json(await decideStep(id, await body(request), user), 202);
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
  }

  function bots(): BotView[] {
    return config.bots.map((bot) => {
      const { llm, model, effort } = resolve(config, usual(bot))!;
      return { id: bot.id, name: bot.name, llm, model, effort: effort ?? null, usualFor: (["lead", "work"] as const).filter((role) => config.channels[role] === bot.id), placesFiles: toolbox?.placesFiles(bot) ?? false };
    });
  }

  async function status(user: User | null): Promise<Status> {
    const day = today();
    const [backlog, memoryUse, runs, quotas, problems] = await Promise.all([
      store.backlog(),
      store.memoryUse(),
      Promise.all(
        Object.entries(config.models).map(async ([name, model]) => ({
          name, used: await store.runsOn(day, name), limit: model.maxRunsPerDay,
        })),
      ),
      readQuotas(plugins),
      noticeProblems(store.shared, config),
    ]);
    return { user, store: config.store.plugin, backlog, memoryUse, runs, quotas, noticeProblems: problems };
  }

  async function showThread(thread: ThreadView): Promise<ThreadDetail> {
    const [messages, steps] = await Promise.all([store.listMessages(thread.id), store.listSteps(thread.id)]);
    return { thread, messages: messages.map(({ id, data }) => ({ id, ...data })), steps };
  }

  function channelFields(input: Record<string, unknown>, current?: Channel): Pick<Channel, "name" | "topic" | "leadBotId" | "workBotId"> {
    const { name = current?.name, topic = current?.topic ?? "" } = input;
    if (typeof name !== "string" || name.trim() === "" || name.length > 60) throw new HttpError(400, "name に、60 文字までの名前を書いてください");
    if (typeof topic !== "string" || topic.length > MAX_TOPIC) throw new HttpError(400, `topic は ${MAX_TOPIC} 文字までです`);
    const { leadBotId = current?.leadBotId ?? config.channels.lead, workBotId = current?.workBotId ?? config.channels.work } = input;
    const known = (id: unknown): id is string => config.bots.some((bot) => bot.id === id);
    if (!known(leadBotId) || !known(workBotId)) throw new HttpError(400, "Bot が見つかりません");
    const worker = config.bots.find(({ id }) => id === workBotId)!;
    if (!mayRead(config, worker, leadBotId)) throw new HttpError(400, `司令役の区画の言葉を、別の区画の「${worker.name}」には渡せません。同じ区画の Bot を選んでください`);
    return { name: name.trim(), topic: topic.trim(), leadBotId, workBotId };
  }

  async function createChannel(input: Record<string, unknown>, user: User | null): Promise<ChannelView> {
    const { id, leadThreadId } = input;
    for (const value of [id, leadThreadId]) {
      if (typeof value !== "string" || !ID_PATTERN.test(value)) throw new HttpError(400, "id と leadThreadId に UUID を入れてください");
    }
    const created = await store.create(newChannel(id as string, leadThreadId as string, channelFields(input), user));
    const [channel] = await store.viewChannels([id as string]);
    // 返事が届かずに、同じものをもう一度送ってきたときは、前に作ったものを返す。
    if (channel?.leadThreadId !== leadThreadId) throw new HttpError(409, "同じ ID のチャンネルか会話がすでにあります");
    await store.confirmDurable();
    if (created) log.info("チャンネルを作りました", { channelId: id, userId: user?.id });
    return channel!;
  }

  /** 司令役の Bot は変えない。会話の続きが、別の Bot の指示で答えられてしまうため。 */
  async function updateChannel(id: string, channel: Channel, input: Record<string, unknown>): Promise<ChannelView> {
    const fields = channelFields({ ...input, leadBotId: channel.leadBotId }, channel);
    const updatedAt = Date.now();
    await store.write([{ table: "channels", id, data: { ...channel, ...fields, updatedAt } }]);
    await store.confirmDurable();
    return { id, ...channel, ...fields, updatedAt };
  }

  /** チャンネルを指せばそのチャンネルの、指さなければ開いた人の、覚えていること。 */
  async function memories(channelId: string | null, user: User | null): Promise<MemoryView[]> {
    if (channelId !== null && !ID_PATTERN.test(channelId)) throw new HttpError(404, "チャンネルが見つかりません");
    return (await (channelId === null ? store.listMemories("person", personOf(user)) : store.listMemories("channel", channelId))).map(({ id, data }) => ({ id, ...data }));
  }

  /** 画面で書いたものは、書いた人の言葉そのものなので、引用は要らない。 */
  async function saveMemories(added: { id: string; data: Memory }[]): Promise<MemoryView[]> {
    const { scope, owner } = added[0]!.data;
    const all = (await store.listMemories(scope, owner)).filter(({ id }) => !added.some((memory) => memory.id === id));
    for (const memory of added) {
      const full = tooLong(all, memory.data);
      if (full !== null) throw new HttpError(400, full);
      all.push(memory);
    }
    await store.write(added.map(({ id, data }) => ({ table: "memories", id, data })));
    await store.confirmDurable();
    return added.map(({ id, data }) => ({ id, ...data }));
  }

  function memoryFields({ text, topic = "" }: Record<string, unknown>): Pick<Memory, "text" | "topic"> {
    if (typeof text !== "string" || text.trim() === "" || text.length > MAX_MEMORY_TEXT) throw new HttpError(400, `覚えることは、1 件を ${MAX_MEMORY_TEXT} 文字までで書いてください`);
    if (typeof topic !== "string" || topic.length > MAX_MEMORY_TOPIC) throw new HttpError(400, `場面や話題の名前は ${MAX_MEMORY_TOPIC} 文字までです`);
    if (looksSecret(text)) throw new HttpError(400, "鍵やトークンに見える値が入っているので、覚えません");
    return { text: text.trim(), ...(topic.trim() !== "" && { topic: topic.trim() }) };
  }

  /** 人が書いた決まりを、まとめて足す。 */
  async function remember({ items, topic, channelId }: Record<string, unknown>, user: User | null): Promise<MemoryView[]> {
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ADDED) throw new HttpError(400, `1 度に足せるのは ${MAX_ADDED} 件までです`);
    if (channelId !== undefined && (typeof channelId !== "string" || !ID_PATTERN.test(channelId) || !(await store.get("channels", channelId)))) throw new HttpError(400, "チャンネルが見つかりません");
    const now = Date.now();
    const added = items.map((item: Record<string, unknown> | null, index) => {
      const id = item?.id;
      if (typeof id !== "string" || !ID_PATTERN.test(id)) throw new HttpError(400, "id に UUID を入れてください");
      const at = now + index;
      return { id, data: {
        ...(channelId === undefined ? { scope: "person" as const, owner: personOf(user) } : { scope: "channel" as const, owner: channelId as string }),
        kind: "rule" as const, ...memoryFields({ text: item!.text, topic }), createdAt: at, updatedAt: at,
      } };
    });
    if (new Set(added.map(({ id }) => id)).size < added.length || (await Promise.all(added.map(({ id }) => store.get("memories", id)))).some((found) => found !== null)) {
      throw new HttpError(409, "同じ ID のものがすでにあります");
    }
    return saveMemories(added);
  }

  /** shared を真にすると、どの区画の Bot にも渡す。区画を足すことはできない。 */
  async function changeMemory(id: string, { topic: _topic, area, ...memory }: Memory, input: Record<string, unknown>): Promise<MemoryView> {
    const fields = memoryFields({ text: memory.text, topic: _topic, ...input });
    if (memory.kind === "note" && fields.topic === undefined) throw new HttpError(400, "メモには、場面や話題の名前を書いてください");
    return (await saveMemories([{ id, data: { ...memory, ...fields, ...(area !== undefined && input.shared !== true && { area }), updatedAt: Date.now() } }]))[0]!;
  }

  async function forget(id: string, memory: Memory) {
    await store.write([forgotten({ id, data: memory })]);
    await store.confirmDurable();
    return { id };
  }

  /** その間に時刻が来て始まっていたら、上書きせずに断る。 */
  async function saveIfUnchanged(before: RecordVersion, record: NewRecord): Promise<void> {
    if (!(await store.writeIf(before, [record]))) throw new HttpError(409, "ちょうど変わったところでした。もう一度押してください");
    await store.confirmDurable();
  }

  async function changeSchedule(before: RecordVersion & { data: Schedule }, action: string): Promise<ScheduleView | { id: string }> {
    const { id, data } = before;
    if (action === "delete") {
      await saveIfUnchanged(before, cancelled({ id, data }));
      return { id };
    }
    const now = Date.now();
    let next: Pick<Schedule, "state" | "nextAt">;
    if (action === "pause") next = { state: "off", nextAt: null };
    else if (action === "resume") {
      const nextAt = nextAfter(data.when, now);
      if (nextAt === null) throw new HttpError(409, "始める時刻が過ぎています。会話の中で、時刻を変えるように頼んでください");
      next = { state: "on", nextAt };
    } else if (action === "run") {
      if (data.state === "off") throw new HttpError(409, "止めている予定です。また動かしてから始めてください");
      const [last] = data.lastThreadId === undefined ? [] : await store.viewThreads([data.lastThreadId]);
      if (last !== undefined && last.state !== "idle") throw new HttpError(409, "前の回が、まだ終わっていません");
      next = { state: "on", nextAt: now };
    } else throw new HttpError(404, "見つかりません");
    const changed: Schedule = { ...data, ...next, updatedAt: now };
    await saveIfUnchanged(before, { table: "schedules", id, data: changed });
    return scheduleView({ id, data: changed });
  }

  async function endWatch(before: RecordVersion & { data: Watch }, action: string) {
    const { id, data } = before;
    if (action !== "delete") throw new HttpError(404, "見つかりません");
    await saveIfUnchanged(before, { table: "watches", id, data: { ...data, state: "ended", nextAt: null, changedAt: Date.now() } });
    return { id };
  }

  /** 最初の指示と一緒に会話を作る。ここより後に会話の記録を書くのは、タスクを取った Pod だけ。 */
  async function createThread(input: Record<string, unknown>, user: User | null, inChannel?: { channelId: string; botId: string }) {
    const bot = config.bots.find((candidate) => candidate.id === (inChannel?.botId ?? input.botId));
    if (!bot) throw new HttpError(400, "Bot が見つかりません");
    const { threadId } = input;
    if (typeof threadId !== "string" || !ID_PATTERN.test(threadId)) throw new HttpError(400, "threadId に UUID を入れてください");
    const { id, text, fileIds } = instruction(input);
    const choice = modelChoice(input.choice);
    const attached = await files.attach(fileIds, personOf(user));
    const now = Date.now();
    const thread: Thread = {
      botId: bot.id, title: titleOf(text.trim() === "" ? attached.refs[0]!.name : text), createdAt: now, updatedAt: now, ...(user && { createdBy: user }),
      ...(inChannel && { channelId: inChannel.channelId, role: "work" }),
    };
    await submit(threadId, id, text, choice, user, attached, [{ table: "threads", id: threadId, data: thread }]);
    return accepted(threadId, id);
  }

  async function addMessage(threadId: string, input: Record<string, unknown>, user: User | null) {
    const { id, text, fileIds } = instruction(input);
    await submit(threadId, id, text, modelChoice(input.choice), user, await files.attach(fileIds, personOf(user)), []);
    return accepted(threadId, id);
  }

  async function accepted(threadId: string, messageId: string): Promise<ThreadDetail> {
    const [[thread], messages] = await Promise.all([store.viewThreads([threadId]), store.viewMessages([messageId])]);
    if (!thread) throw new HttpError(409, "この指示は、別の会話で受け付けています");
    return { thread, messages, steps: [] };
  }

  /** 許可への返事も指示と同じ列に並べる。許可されたことは、列から取った Pod が 1 回だけ行う。 */
  async function decideStep(id: string, { decision }: Record<string, unknown>, user: User | null): Promise<ThreadDetail> {
    if (decision !== "approve" && decision !== "reject") throw new HttpError(400, "decision に approve か reject を入れてください");
    const [view] = await store.viewSteps([id]);
    if (!view?.approval) throw new HttpError(404, "許可を尋ねた記録が見つかりません");
    const { id: _id, approval, ...step } = view;
    const { threadId } = step;
    const now = Date.now();
    if (approval.state === "waiting" && approval.expiresAt <= now) throw new HttpError(409, "許可を待つ期限（24 時間）が過ぎました。必要なら、もう一度頼んでください");
    const approved = decision === "approve";
    const text = `${approved ? "許可しました" : "断りました"}: ${approval.summary}`;
    const messageId = newId(now);
    const decided: ApprovalRequest = { ...approval, state: approved ? "approved" : "rejected", decidedAt: now, ...(user && { decidedBy: user }) };
    const rejected: TaskStep = { ...step, state: "rejected", finishedAt: now };
    const message: Message = {
      threadId, role: "decision", text, createdAt: now, stepId: id, choice: { by: "person", llm: approval.llm, ...(approval.model && { model: approval.model }), ...(approval.effort && { effort: approval.effort }) }, ...(user && { author: user }),
    };
    const result = await store.submit(threadId, messageId, [
      { table: "approvals", id, data: decided },
      ...(approved ? [] : [{ table: "task_steps" as const, id, data: rejected }]),
      { table: "messages", id: messageId, data: message },
    ], id);
    if (result !== "accepted") throw new HttpError(409, "この許可には、もう返事があります");
    log.info("許可に返事がありました", { threadId, stepId: id, decision, userId: user?.id });
    await store.confirmDurable();
    return { ...(await accepted(threadId, messageId)), steps: await store.viewSteps([id]) };
  }

  function modelChoice(value: unknown): ModelChoice | undefined {
    if (value === undefined) return undefined;
    const { by, llm, model, effort: given } = (value ?? {}) as Record<string, unknown>;
    if (by === "ai") return { by };
    if (by !== "person" || typeof llm !== "string" || (model !== undefined && typeof model !== "string")) throw new HttpError(400, "選んだモデルが見つかりません");
    const effort = EFFORTS.find((level) => level === given);
    if (given !== undefined && effort === undefined) throw new HttpError(400, "effort を読めません");
    const resolved = resolve(config, { llm, ...(model !== undefined && { model }), ...(effort && { effort }) });
    if (!resolved) throw new HttpError(400, "選んだモデルが見つかりません");
    if (effort && resolved.effort !== effort) throw new HttpError(400, `${resolved.model} は、エフォートの ${effort} に対応していません`);
    return { by, ...resolved };
  }

  async function checkRoom(): Promise<void> {
    if (((await store.memoryUse()) ?? 0) > maxMemoryUse) throw new HttpError(503, "Redis の空き容量が少ないので、新しい指示とファイルを受け付けていません");
  }

  /** 中身は人や Bot が作ったものなので、画像のほかは開かせずに保存させ、画像も、画面と同じ場所のものとしては動かさない。 */
  async function download(request: Request, id: string, view: boolean): Promise<Response> {
    const etag = `"${id}${view ? "-view" : ""}"`;
    const headers = {
      etag, "cache-control": "private, no-cache", "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
      "cross-origin-resource-policy": "same-origin",
    };
    // 同じ ID の中身は変わらない。見てよいかと、まだあるかは、毎回確かめる。
    if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    const found = await files.read(id, view);
    if (!found) throw new HttpError(404, "ファイルがありません。消されたか、置いておく期限が過ぎました");
    const { file: { name }, type, bytes } = found;
    const shown = type.startsWith("image/");
    return new Response(new Uint8Array(bytes), {
      headers: {
        ...headers, "content-type": shown ? type : "application/octet-stream", "content-length": String(bytes.length),
        "content-disposition": `${shown ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      },
    });
  }

  async function submit(
    threadId: string, messageId: string, text: string, choice: ModelChoice | undefined, user: User | null,
    attached: Awaited<ReturnType<Files["attach"]>>, extra: NewRecord[],
  ): Promise<void> {
    await checkRoom();
    const message: Message = { threadId, role: "user", text, createdAt: Date.now(), ...(user && { author: user }), ...(choice && { choice }), ...(attached.refs.length > 0 && { files: attached.refs }) };
    const result = await store.submit(threadId, messageId, [...extra, ...attached.records, { table: "messages", id: messageId, data: message }]);
    if (result === "conflict") throw new HttpError(409, "同じ ID の会話がすでにあります");
    // 受け付けたと答えるのは、Redis のディスクに残ったと確かめてから。
    await store.confirmDurable();
  }

  async function stop(threadId: string, user: User | null) {
    log.info("停止を受け付けました", { threadId, userId: user?.id });
    await stopThread(store, threadId);
    await store.confirmDurable();
    return (await store.viewThreads([threadId]))[0];
  }
}

const scheduleView = ({ id, data }: { id: string; data: Schedule }): ScheduleView => ({ id, ...data, whenText: describeWhen(data.when) });

function titleOf(text: string): string {
  // 絵文字などの途中で切らないように、文字ごとに分けて数える。
  return Array.from(text.trim().split("\n")[0]!).slice(0, 60).join("");
}

/** 会話と指示の ID はブラウザが付ける。同じ id の指示は、何度届いても 1 回だけ受け付ける。 */
function instruction({ id, text, files = [] }: Record<string, unknown>): { id: string; text: string; fileIds: string[] } {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) throw new HttpError(400, "id に UUID を入れてください");
  if (!Array.isArray(files) || !files.every((file) => typeof file === "string" && ID_PATTERN.test(file))) throw new HttpError(400, "files に、送ったファイルの ID を並べてください");
  if (typeof text !== "string" || (text.trim() === "" && files.length === 0)) throw new HttpError(400, "指示を書いてください");
  if (text.length > MAX_TEXT) throw new HttpError(413, `指示は ${MAX_TEXT} 文字までです`);
  return { id, text, fileIds: files };
}

/** 中身を読む。上限を超えたら、届き終わるのを待たずに断る。 */
async function bytesOf(request: Request, limit: number): Promise<Uint8Array> {
  const tooLarge = () => new HttpError(413, `ファイルは 1 つ ${sizeText(limit)} までです`);
  if (Number(request.headers.get("content-length") ?? 0) > limit) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const value: unknown = await request.json().catch(() => null);
  if (typeof value !== "object" || value === null) throw new HttpError(400, "JSON の形が正しくありません");
  return value as Record<string, unknown>;
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: SECURITY_HEADERS });
}
