import { setTimeout as sleep } from "node:timers/promises";
import { getLogger } from "@logtape/logtape";
import type { PluginContext } from "@du-et-yourself/core/ports";
import type { Place, Remote } from "@du-et-yourself/plugin-ssh/remote";
import type { Claim, Claims } from "./claims.ts";
import { RESTORE, save, TOO_BIG } from "./saved.ts";

const log = getLogger(["du-et-yourself", "plugins", "agent-sandbox"]);

export type PlacesOptions = {
  /** 作業場の種類。初めのものを、選ばなかったときに使う。 */
  kinds: { name: string; pool: string }[];
  port: number;
  /** 同時に借りる数の上限。 */
  max: number;
  /** この間動いていない会話の作業場を返す。 */
  idleMs: number;
  /** 空きと起動を待つ上限。 */
  waitMs: number;
  /** 変化を見に行く間隔。 */
  pollMs: number;
  sweepMs: number;
  maxSavedBytes: number;
};

const DAY_SECONDS = 24 * 60 * 60;
/** 写しと、選んだ種類を残す日数。 */
const KEEP_SECONDS = 14 * DAY_SECONDS;
/** 返し忘れたときに、Kubernetes の側で片付けるまでの時間。 */
const LIFETIME_MS = DAY_SECONDS * 1000;
const PREPARE_SECONDS = 600;
const SAVE_SECONDS = 120;
/** 中身を整えた印。作業フォルダーの隣に置く。 */
const PREPARED = '"../.prepared-$(basename "$PWD")"';

const nameOf = (threadId: string) => `thread-${threadId}`;
const threadOf = (name: string) => name.replace(/^thread-/, "");

/** 会話ごとに 1 つの作業場。要るときに借り、動いていない間は写しを残して返す。 */
export class Places {
  private readonly claims: Claims;
  private readonly context: Pick<PluginContext, "shared" | "busy">;
  private readonly options: PlacesOptions;
  /** この Pod が、中身を整えたと確かめた作業場。 */
  private readonly prepared = new Map<string, string>();
  /** 前に写してから、使った会話。 */
  private readonly touched = new Set<string>();
  /** locate の中で使うので、後から入れる。 */
  remote!: Remote;

  constructor(claims: Claims, context: Pick<PluginContext, "shared" | "busy">, options: PlacesOptions) {
    this.claims = claims;
    this.context = context;
    this.options = options;
  }

  /** 会話の作業場を返す。なければ借り、写しがあれば戻す。 */
  async locate(threadId: string, signal: AbortSignal): Promise<Place> {
    const { shared } = this.context;
    await shared.set(key.used(threadId), String(Date.now()), DAY_SECONDS);
    this.touched.add(threadId);
    const { host, id } = await this.borrow(threadId, AbortSignal.any([signal, AbortSignal.timeout(this.options.waitMs)]), signal);
    const place = { host, port: this.options.port, id };
    if (this.prepared.get(threadId) !== id) {
      await this.prepare(threadId, place, signal);
      this.prepared.set(threadId, id);
    }
    return place;
  }

  private async borrow(threadId: string, signal: AbortSignal, stopped: AbortSignal): Promise<NonNullable<Claim["ready"]>> {
    const name = nameOf(threadId);
    let reason = "空きがありません";
    try {
      for (;;) {
        const claim = await this.claims.get(name);
        if (claim?.ready && !claim.leaving) return claim.ready;
        if (claim) reason = claim.reason;
        else if (await this.makeRoom()) {
          await this.claims.create(name, await this.poolOf(threadId), Date.now() + LIFETIME_MS);
          log.info("作業場を借ります", { threadId });
          continue;
        }
        await sleep(this.options.pollMs, undefined, { signal });
      }
    } catch (error) {
      if (stopped.aborted || !signal.aborted) throw error;
      throw new Error(`作業場を用意できませんでした（${reason}）`);
    }
  }

  /** 上限に達していたら、一番長く動いていない会話の作業場を返す。空いていれば true。 */
  private async makeRoom(): Promise<boolean> {
    const claims = await this.claims.list();
    if (claims.length < this.options.max) return true;
    if (claims.some((claim) => claim.leaving)) return false;
    const [oldest] = (await this.resting(claims)).toSorted((a, b) => a.usedAt - b.usedAt);
    if (oldest) await this.giveBack(oldest.claim);
    return false;
  }

  /** 動いていない会話の作業場。写せていない変更があるものは入れない。 */
  private async resting(claims: Claim[]): Promise<{ claim: Claim; usedAt: number }[]> {
    const { shared, busy } = this.context;
    const rows = await Promise.all(claims.filter((claim) => !claim.leaving).map(async (claim) => {
      const threadId = threadOf(claim.name);
      if ((await busy(threadId)) || (await shared.get(key.unsaved(threadId))) !== null) return [];
      return [{ claim, usedAt: Number((await shared.get(key.used(threadId))) ?? claim.createdAt) }];
    }));
    return rows.flat();
  }

  private async giveBack({ name }: Claim): Promise<void> {
    await this.claims.delete(name);
    this.prepared.delete(threadOf(name));
    log.info("作業場を返しました", { threadId: threadOf(name) });
  }

  private async prepare(threadId: string, place: Place, signal: AbortSignal): Promise<void> {
    const run = (script: string, stdin = "") => this.remote.exec({ threadId, signal, place, stdin, script, timeoutSeconds: PREPARE_SECONDS });
    // 別の Pod の Orchestrator が、もう整えていることがある。
    if ((await run(`test -e ${PREPARED}`)).code === 0) return;
    const saved = await this.context.shared.get(key.saved(threadId));
    if (saved !== null) {
      const { code, output } = await run(RESTORE, saved);
      if (code !== 0) throw new Error(`前の作業場の変更を戻せませんでした。\n${output}`);
      log.info("作業場に、写した変更を戻しました", { threadId });
    }
    await run(`touch ${PREPARED}`);
  }

  /** 会話が 1 回答え終えた。push していない変更を写す。 */
  async settle(threadId: string): Promise<string | null> {
    if (!this.touched.delete(threadId)) return null;
    const { shared } = this.context;
    const claim = await this.claims.get(nameOf(threadId));
    // 途中で作業場が消えていたら、前の写しを残す。
    if (!claim?.ready || claim.leaving || this.prepared.get(threadId) !== claim.ready.id) return null;
    const { maxSavedBytes, port } = this.options;
    const { code, output } = await this.remote.exec({
      threadId, place: { ...claim.ready, port }, signal: AbortSignal.timeout((SAVE_SECONDS + 30) * 1000), timeoutSeconds: SAVE_SECONDS,
      script: save(maxSavedBytes), maxBytes: maxSavedBytes * 2,
    }).catch((error: Error) => ({ code: 1, output: error.message }));
    if (code === 0) {
      if (output === "") await shared.delete(key.saved(threadId));
      else await shared.set(key.saved(threadId), output, KEEP_SECONDS);
      await shared.delete(key.unsaved(threadId));
      return null;
    }
    await shared.set(key.unsaved(threadId), "1", DAY_SECONDS);
    if (code === TOO_BIG) {
      return `（push していない変更が ${Math.ceil(Number(output) / 1024 / 1024)} MB あり、写しを残せません。作業場は、借りてから 24 時間で消えます。残すには、push を頼んでください。）`;
    }
    log.warn("作業場の変更を写せませんでした", { threadId, reason: output });
    return "（push していない変更の写しを残せませんでした。作業場は、借りてから 24 時間で消えます。）";
  }

  async kindOf(threadId: string): Promise<string> {
    const chosen = await this.context.shared.get(key.kind(threadId));
    return this.options.kinds.some(({ name }) => name === chosen) ? chosen! : this.options.kinds[0]!.name;
  }

  private async poolOf(threadId: string): Promise<string> {
    const kind = await this.kindOf(threadId);
    return this.options.kinds.find(({ name }) => name === kind)!.pool;
  }

  /** 作業場の種類を替える。いまの作業場は、写しを残してから返す。写せなければ、理由を返して何もしない。 */
  async choose(threadId: string, kind: string): Promise<string | null> {
    if ((await this.kindOf(threadId)) === kind) return null;
    const claim = await this.claims.get(nameOf(threadId));
    if (claim) {
      this.touched.add(threadId);
      const problem = await this.settle(threadId);
      if (problem !== null) return problem;
      if (!claim.leaving) await this.giveBack(claim);
    }
    await this.context.shared.set(key.kind(threadId), kind, KEEP_SECONDS);
    return null;
  }

  /** しばらく動いていない会話の作業場を返す。どの Pod が何度しても同じ結果になる。 */
  async sweep(now = Date.now()): Promise<void> {
    for (const { claim, usedAt } of await this.resting(await this.claims.list())) {
      if (now - usedAt >= this.options.idleMs) await this.giveBack(claim);
    }
  }

  start(): () => Promise<void> {
    let last: Promise<void> = Promise.resolve();
    const timer = setInterval(() => {
      last = this.sweep().catch((error) => log.warn("使っていない作業場を返せませんでした", { error }));
    }, this.options.sweepMs);
    return () => {
      clearInterval(timer);
      return last;
    };
  }
}

const key = {
  used: (threadId: string) => `sandbox:used:${threadId}`,
  saved: (threadId: string) => `sandbox:saved:${threadId}`,
  unsaved: (threadId: string) => `sandbox:unsaved:${threadId}`,
  kind: (threadId: string) => `sandbox:kind:${threadId}`,
};
