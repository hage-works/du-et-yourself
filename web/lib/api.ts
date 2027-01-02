import type { FileRef, ModelChoice } from "@du-et-yourself/core/records";
import type { BotView, ChannelView, FileLimitsView, MemoryView, ModelView, ScheduleView, Status, ThreadDetail, ThreadView, WatchView } from "@du-et-yourself/core/views";

/** Orchestrator が断った。つながらなかったときの例外とは区別する。 */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const TIMEOUT_MS = 20_000;
/** 外から細い回線でファイルを送るときは、時間がかかる。 */
const UPLOAD_TIMEOUT_MS = 180_000;

async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    ...(body !== undefined && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  return read(response);
}

async function put<T>(path: string, body: Blob): Promise<T> {
  return read(await fetch(`/api/${path}`, { method: "PUT", body, headers: { "content-type": "application/octet-stream" }, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) }));
}

async function read<T>(response: Response): Promise<T> {
  if (response.ok) return (await response.json()) as T;
  const { error } = (await response.json().catch(() => ({}))) as { error?: string };
  throw new ApiError(response.status, error ?? `Orchestrator が ${response.status} を返しました`);
}

export type ChannelInput = { name: string; topic: string; leadBotId?: string; workBotId?: string };

export const api = {
  bots: () => request<BotView[]>("bots"),
  models: () => request<ModelView[]>("models"),
  status: () => request<Status>("status"),
  thread: (id: string) => request<ThreadDetail>(`threads/${id}`),
  createThread: (input: { threadId: string; botId: string; id: string; text: string; files: string[]; choice: ModelChoice }) => request<ThreadDetail>("threads", input),
  createChannel: (input: ChannelInput & { id: string; leadThreadId: string }) => request<ChannelView>("channels", input),
  updateChannel: (id: string, input: ChannelInput) => request<ChannelView>(`channels/${id}`, input),
  /** 司令役を通さずに、チャンネルにスレッドを起こす。 */
  startThread: (channelId: string, input: { threadId: string; id: string; text: string; files: string[]; choice?: ModelChoice }) => request<ThreadDetail>(`channels/${channelId}/threads`, input),
  addMessage: (threadId: string, input: { id: string; text: string; files: string[]; choice: ModelChoice }) => request<ThreadDetail>(`threads/${threadId}/messages`, input),
  fileLimits: () => request<FileLimitsView>("files"),
  putFile: (id: string, name: string, body: Blob) => put<FileRef>(`files/${id}?name=${encodeURIComponent(name)}`, body),
  /** 縮めた画像を足す。 */
  putView: (id: string, body: Blob) => put<FileRef>(`files/${id}/view`, body),
  hasFile: async (id: string) => (await fetch(`/api/files/${id}`, { method: "HEAD", signal: AbortSignal.timeout(TIMEOUT_MS) })).status !== 404,
  removeFile: (id: string) => request<{ id: string }>(`files/${id}/remove`, {}),
  /** チャンネルを指さなければ、開いた人の、覚えていること。 */
  memories: (channelId?: string) => request<MemoryView[]>(channelId === undefined ? "memories" : `memories?channel=${channelId}`),
  addMemories: (input: { items: { id: string; text: string }[]; topic: string; channelId?: string }) => request<MemoryView[]>("memories", input),
  /** shared を真にすると、どの区画の Bot にも渡す。 */
  changeMemory: (id: string, input: { text?: string; topic?: string; shared?: true }) => request<MemoryView>(`memories/${id}`, input),
  forgetMemory: (id: string) => request<{ id: string }>(`memories/${id}/forget`, {}),
  schedules: () => request<ScheduleView[]>("schedules"),
  changeSchedule: (id: string, action: "pause" | "resume" | "run") => request<ScheduleView>(`schedules/${id}/${action}`, {}),
  deleteSchedule: (id: string) => request<{ id: string }>(`schedules/${id}/delete`, {}),
  watches: () => request<WatchView[]>("watches"),
  deleteWatch: (id: string) => request<{ id: string }>(`watches/${id}/delete`, {}),
  /** ログインを終える。次に画面を開くと、ログインから始まる。 */
  logOut: async () => {
    const response = await fetch("/auth/logout", { method: "POST", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new ApiError(response.status, `Orchestrator が ${response.status} を返しました`);
  },
  /** 許可を待っている道具に返事をする。 */
  decide: (stepId: string, decision: "approve" | "reject") => request<ThreadDetail>(`steps/${stepId}/decision`, { decision }),
  /** 道具の結果の全文。古くなって消えていたら null。 */
  stepOutput: (stepId: string) => request<{ output: string | null }>(`steps/${stepId}/output`),
  /** いまこの会話を見ているか。見ている間は、知らせを送らない。画面を閉じるときにも届くように、応答を待たずに送る。 */
  viewing: (threadId: string, on: boolean) => fetch(`/api/threads/${threadId}/viewing`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on }), keepalive: true,
  }),
  stop: (threadId: string) => request<{ thread: ThreadView }>(`threads/${threadId}/stop`, {}),
};

export function reasonOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Orchestrator につながりませんでした";
}
