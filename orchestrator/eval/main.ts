import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import type { ModelRequest, SessionLog } from "@du-et-yourself/core/ports";
import { channelGuide, channelTools, type Reporting } from "@du-et-yourself/core/channels";
import { Attachments, fileGuide, Files, fileTools } from "@du-et-yourself/core/files";
import { newId } from "@du-et-yourself/core/id";
import { memoriesFor, memoryContext, memoryGuide, memoryTools, type StoredMemory } from "@du-et-yourself/core/memory";
import { systemPromptOf } from "@du-et-yourself/core/prompt";
import { scheduleGuide, scheduleTools } from "@du-et-yourself/core/schedules";
import { Search } from "@du-et-yourself/core/search";
import type { Channel, Message, NewRecord, Schedule, Thread } from "@du-et-yourself/core/records";
import type { Claim, RedisStore } from "@du-et-yourself/core/redis/store";
import { carryOut, Toolbox, ToolRun } from "@du-et-yourself/core/tools";
import { buildPrompt } from "@du-et-yourself/core/worker";
import type { StepView } from "@du-et-yourself/core/views";
import { llamaServer } from "@du-et-yourself/plugin-llama-server/plugin";
import { startHome } from "../test/home.ts";
import { startServices } from "../test/services.ts";
import { SEED, TASKS, type EvalTask, type Outcome } from "./tasks.ts";

/**
 * 家の LLM が、道具を正しく使って仕事を終えられるかを測る。
 * モデルのプラグイン、道具、許可、中継は本番と同じもの。GitHub と作業環境は、この機械の中に一時的に作る。Redis は要らない。
 */
const { values } = parseArgs({
  options: {
    url: { type: "string" }, model: { type: "string" }, times: { type: "string", default: "1" }, only: { type: "string" },
  },
});
const { LLAMA_SERVER_API_KEY: apiKey } = process.env;
if (!values.url || !values.model || !apiKey) {
  console.error("使い方: LLAMA_SERVER_API_KEY=鍵 node eval/main.ts --url http://機械:番号 --model 名前 [--times 回数] [--only 課題の名前の一部]");
  process.exit(2);
}

/** 1 つの課題にかけてよい時間。 */
const TIMEOUT_MS = 10 * 60 * 1000;

/** 道具を受け持つ部分が使う分だけの、記録の置き場所。 */
function memoryStore() {
  const tables = new Map<string, unknown>();
  const outputs = new Map<string, string>();
  const contents = new Map<string, Buffer>();
  const write = async (records: NewRecord[]) => { for (const { table, id, data } of records) tables.set(`${table}:${id}`, data); };
  const viewSteps = async (ids: string[]) => ids.flatMap((id): StepView[] => {
    const step = tables.get(`task_steps:${id}`) as Omit<StepView, "id"> | undefined;
    const approval = tables.get(`approvals:${id}`) as StepView["approval"];
    return step ? [{ id, ...step, ...(approval && { approval }) }] : [];
  });
  const rows = (table: string) => [...tables].filter(([key]) => key.startsWith(`${table}:`)).map(([key, data]) => ({ id: key.slice(table.length + 1), data }));
  const ids = () => [...tables.keys()].filter((key) => key.startsWith("task_steps:")).map((key) => key.slice("task_steps:".length));
  const store = {
    write,
    writeAs: (_claim: Claim, records: NewRecord[]) => write(records),
    blobs: {
      put: async (name: string, bytes: Uint8Array) => void contents.set(name, Buffer.from(bytes)),
      get: async (name: string) => contents.get(name) ?? null,
      delete: async (names: string[]) => { for (const name of names) contents.delete(name); },
    },
    listFiles: async () => rows("files"),
    channelThreads: async (channelId: string, limit: number) => (await rows("threads") as { id: string; data: Thread }[])
      .filter(({ data }) => data.channelId === channelId && data.role === "work").toSorted((a, b) => b.data.createdAt - a.data.createdAt).slice(0, limit)
      .map((row) => ({ ...row, state: rows("messages").some(({ data }) => (data as Message).threadId === row.id) ? "queued" as const : "idle" as const })),
    listMessages: async (threadId: string) => (rows("messages") as { id: string; data: Message }[]).filter(({ data }) => data.threadId === threadId),
    get: async (table: string, id: string) => tables.get(`${table}:${id}`) ?? null,
    listMemories: async (scope: string, owner: string) => (rows("memories") as StoredMemory[])
      .filter(({ data }) => data.scope === scope && data.owner === owner && data.forgottenAt === undefined).toReversed(),
    searchMessages: async (terms: string[], limit: number, accept: (id: string, thread: Thread) => boolean) => {
      const search = new Search<{ threadId: string; thread: Thread; message: Message }>(terms, limit);
      for (const { data: message } of (rows("messages") as { id: string; data: Message }[]).toReversed()) {
        const thread = tables.get(`threads:${message.threadId}`) as Thread;
        if (accept(message.threadId, thread)) search.add(message.text, { threadId: message.threadId, thread, message });
      }
      const { items: hits, partial } = search.results();
      return { hits, partial, complete: true };
    },
    listSchedules: async (owner: string) => (rows("schedules") as { id: string; data: Schedule }[]).filter(({ data }) => data.owner === owner && data.state !== "ended"),
    saveStepOutput: async (id: string, text: string) => void outputs.set(id, text),
    stepOutput: async (id: string) => outputs.get(id) ?? null,
    waitingStep: async () => (await viewSteps(ids())).find((step) => step.approval?.state === "waiting") ?? null,
    viewSteps,
    confirmDurable: async () => {},
  };
  return { store: store as unknown as RedisStore, list: () => viewSteps(ids()), rows };
}

type Result = { passed: boolean; reason: string; seconds: number; calls: number; wrong: number; outputTokens: number };

async function runTask(task: EvalTask): Promise<Result> {
  const cleanups: (() => unknown)[] = [];
  const startedAt = Date.now();
  let calls = 0;
  let wrong = 0;
  let outputTokens = 0;
  try {
    const cleanup = { after: (run: () => unknown) => void cleanups.push(run) };
    const home = await startHome(cleanup);
    const services = await startServices(cleanup);
    for (const [name] of services.tools) home.config.tools[name] = { plugin: name, approval: {}, settings: {} };
    const bot = home.config.bots[0]!;
    bot.toolsets.push(...services.tools.map(([name]) => name));
    const toolbox = new Toolbox(home.config, new Map([...home.tools, ...services.tools]));
    const { store, list, rows } = memoryStore();
    const files = new Files(store);
    const notes = new Map<string, string>();
    const shared = { get: async (key: string) => notes.get(key) ?? null, set: async (key: string, value: string) => void notes.set(key, value) };
    const transcripts = new Map<string, string[]>();
    const sessions: SessionLog = {
      appendSession: async (key, entries) => void transcripts.set(key, [...(transcripts.get(key) ?? []), ...entries.map((entry) => entry.json)]),
      loadSession: async (key) => transcripts.get(key) ?? [],
    };
    const plugin = llamaServer({ url: values.url!.replace(/\/$/, ""), apiKey: apiKey!, sessions, shared, file: (id) => files.forModel(id) });
    const said = randomUUID();
    const claim: Claim = { threadId: randomUUID(), fence: "1", taskId: randomUUID(), attempt: 1, stopped: false, queue: "front", noteIds: [], messageIds: [said] };
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const folder = `${home.workspace}/${claim.threadId}`;
    mkdirSync(folder, { recursive: true });
    const sh = (cwd: string) => (script: string): string | null => {
      try { return execFileSync("bash", ["-c", script], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { return null; }
    };
    sh(folder)(SEED);

    const now = Date.now();
    const channelId = randomUUID();
    const channel: Channel = { name: "octo/app", topic: "octo/app の世話をする。", leadBotId: bot.id, workBotId: bot.id, leadThreadId: claim.threadId, createdAt: now, updatedAt: now };
    const context = task.role && { id: channelId, channel, role: task.role };
    const thread: Thread = { botId: bot.id, title: task.name, createdAt: now, updatedAt: now, ...(task.role && { channelId, role: task.role }) };
    const attached = await Promise.all((task.files ?? []).map(({ name, text }) => files.add(newId(), name, "", Buffer.from(text))));
    const messages: { id: string; data: Message }[] = [{ id: said, data: { threadId: claim.threadId, role: "user", text: task.prompt, createdAt: now, ...(attached.length > 0 && { files: attached }) } }];
    const attachments = new Attachments(files, messages.map(({ data }) => data));
    const past = (task.past ?? []).map(({ title, text, inChannel = false }, index): NewRecord[] => {
      const id = newId(now - 1_000 + index);
      const at = now - 86_400_000 + index;
      return [
        { table: "threads", id, data: { botId: bot.id, title, createdAt: at, updatedAt: at, ...(inChannel && { channelId, role: "work", lastReport: { kind: "done", summary: text ?? "終わりました", at } }) } },
        ...(text === undefined || inChannel ? [] : [{ table: "messages" as const, id: newId(at), data: { threadId: id, role: "user" as const, text, createdAt: at } }]),
      ];
    }).flat();
    await store.writeAs(claim, [
      { table: "threads", id: claim.threadId, data: thread }, ...past,
      ...(task.rules ?? []).map((rule): NewRecord => ({ table: "memories", id: newId(now), data: { scope: "person", owner: "", kind: "rule", createdAt: now, updatedAt: now, ...rule } })),
    ]);
    const before = new Set(rows("threads").map(({ id }) => id));
    const reporting: Reporting = { report: null };
    // 本番の回（worker.ts）と同じ材料で、同じ並びの指示を作る。
    const memory = memoryContext(thread, messages, claim);
    const reads = await plugin.reads!();
    const own = [
      ...(context ? channelTools({ store, claim, config: home.config, bot, context, messages, reporting }) : []),
      ...memoryTools({ store, claim, config: home.config, bot, context: memory, messages }),
      ...scheduleTools({ store, claim, config: home.config, bot, context: memory, messages }),
      ...fileTools({ attachments, reads, placed: toolbox.placesFiles(bot), sharable: true }),
    ];
    const systemPrompt = systemPromptOf({
      bot, tools: toolbox.guide(bot), schedules: scheduleGuide(), files: fileGuide(toolbox.placesFiles(bot)), memory: memoryGuide(await memoriesFor(store, bot, memory)), channel: context ? await channelGuide(store, context) : null,
    });

    const ask = async (prompt: string, resume?: ModelRequest["resume"]) => {
      const tools = new ToolRun({ store, claim, bot, toolbox, pick: { llm: "home" }, signal, attachments, reads, own });
      const result = await plugin.run({
        threadId: claim.threadId, model: values.model!, systemPrompt, prompt, tools: [],
        functions: [...own, ...toolbox.specs(bot)],
        callTool: async (name, input) => {
          calls++;
          const output = await tools.call(name, input);
          // 知らない道具か、形の違う値。
          if (/という道具はありません|に渡した値が正しくない/.test(output.text)) wrong++;
          return output;
        },
        ...(resume && { resume }), signal: AbortSignal.any([signal, tools.giveUp.signal]), onText: () => {},
      });
      if (result.kind !== "answer") throw new Error(result.kind === "failed" || result.kind === "unavailable" ? result.reason : result.kind);
      outputTokens += result.usage?.outputTokens ?? 0;
      return result;
    };
    let result = await ask(buildPrompt(messages, [said], false, [], [], attachments));
    if (task.approve) {
      const waiting = await store.waitingStep(claim.threadId);
      if (!waiting?.approval) return { passed: false, reason: "許可を尋ねていない", seconds: (Date.now() - startedAt) / 1000, calls, wrong, outputTokens };
      const { id, approval } = waiting;
      await store.writeAs(claim, [{ table: "approvals", id, data: { ...approval, state: "approved", decidedAt: Date.now() } }]);
      result = await ask(await carryOut(store, claim, bot, toolbox, id, attachments, signal), result.session);
    }
    for (const line of [...transcripts.values()].flat()) if (line.includes("渡された値が JSON として読めない")) { calls++; wrong++; }
    const outcome: Outcome = { answer: result.text, steps: await list(), pulls: home.pulls, work: sh(folder), github: sh(home.repository),
      report: reporting.report,
      started: (rows("threads") as { id: string; data: Thread }[]).filter(({ id }) => !before.has(id)).map(({ data }) => data.title),
      handed: (rows("threads") as { id: string; data: Thread }[])
        .filter(({ id }) => before.has(id) && id !== claim.threadId && past.every((record) => record.table !== "messages" || record.data.threadId !== id) && rows("messages").some(({ data }) => (data as Message).threadId === id))
        .map(({ data }) => data.title),
      memories: (rows("memories") as StoredMemory[]).map(({ data }) => data).filter(({ forgottenAt }) => forgottenAt === undefined),
      schedules: (await store.listSchedules("")).map(({ data }) => data),
      pages: services.pages,
      shared: await Promise.all(attachments.shared.map(async ({ id, name }) => ({ name, text: (await files.read(id))!.bytes.toString() }))),
    };
    const reason = task.judge(outcome);
    if (reason !== null) console.error(`--- ${task.name}: ${reason}\n${result.text}\n${outcome.steps.map((step) => `${step.tool} ${step.state} ${step.input.slice(0, 200)}`).join("\n")}`);
    return { passed: reason === null, reason: reason ?? "", seconds: (Date.now() - startedAt) / 1000, calls, wrong, outputTokens };
  } catch (error) {
    return { passed: false, reason: error instanceof Error ? error.message : String(error), seconds: (Date.now() - startedAt) / 1000, calls, wrong, outputTokens };
  } finally {
    for (const run of cleanups.toReversed()) await run();
  }
}

const tasks = TASKS.filter((task) => !values.only || task.name.includes(values.only));
const results = new Map<string, Result[]>();
for (let round = 0; round < Number(values.times); round++) {
  for (const task of tasks) {
    const result = await runTask(task);
    results.set(task.name, [...(results.get(task.name) ?? []), result]);
    console.error(`${result.passed ? "合格" : "不合格"} ${task.name}（${Math.round(result.seconds)} 秒、道具 ${result.calls} 回${result.reason && `、${result.reason}`}）`);
  }
}

const all = [...results.values()].flat();
const sum = (pick: (result: Result) => number, of = all) => of.reduce((total, result) => total + pick(result), 0);
const rate = (part: number, whole: number) => `${part} / ${whole}（${whole === 0 ? 0 : Math.round((part / whole) * 100)}%）`;
console.log(`# ${values.model}\n
| 課題 | 合格 | 平均の時間 | 平均の道具の回数 | 不合格の理由 |
| --- | --- | --- | --- | --- |
${[...results].map(([name, of]) => `| ${name} | ${of.filter((r) => r.passed).length} / ${of.length} | ${Math.round(sum((r) => r.seconds, of) / of.length)} 秒 | ${(sum((r) => r.calls, of) / of.length).toFixed(1)} | ${[...new Set(of.map((r) => r.reason).filter(Boolean))].join("、")} |`).join("\n")}

- 合格: ${rate(all.filter((r) => r.passed).length, all.length)}
- 正しい形での道具の呼び出し: ${rate(sum((r) => r.calls - r.wrong), sum((r) => r.calls))}
- 1 秒あたりの出力: ${(sum((r) => r.outputTokens) / sum((r) => r.seconds)).toFixed(1)} トークン（道具を待つ時間も含む）`);
process.exit(0);
