import { createHash } from "node:crypto";
import { getLogger } from "@logtape/logtape";

const log = getLogger(["du-et-yourself", "plugin", "search"]);

export type Query = {
  query: string;
  period?: "day" | "week" | "month" | "year" | undefined;
  site?: string | undefined;
};

export type Found = { title: string; url: string; content: string };

/** 頼み先が答えられなかった理由。spent は月の枠を使い切ったこと、busy は短い間に頼みすぎたこと。 */
export type Trouble = "spent" | "busy" | "key" | "failed";

export type Answer<T> = { ok: true; value: T } | { ok: false; trouble: Trouble; detail?: string | undefined };

/** 検索を頼む先。サービスごとの違いは、この中に閉じる。 */
export type Provider = {
  name: string;
  /** 1 か月に頼む回数の上限。サービスの無料の枠に合わせる。 */
  monthly: number;
  search(query: Query, signal: AbortSignal): Promise<Answer<Found[]>>;
  /** 直接読んでも文字がないページ（画面をスクリプトで作るページ）を、代わりに読む。できないサービスでは書かない。 */
  read?(url: string, signal: AbortSignal): Promise<Answer<string>>;
};

/** 数と、前の結果を置く場所。Pod が替わっても、いくつあっても、同じものを見る。 */
export type Store = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  increment(key: string, ttlSeconds: number): Promise<number>;
};

/** 月をまたいでも、その月の数が残る長さ。 */
const MONTH_SECONDS = 40 * 24 * 60 * 60;
/** 同じ言葉で探し直したときに、前の結果を使う期間。1 つの調べごとの中で、同じ検索を繰り返しても枠を減らさない。 */
const REUSE_SECONDS = 60 * 60;

/**
 * 検索を、並べた順に頼む。月の回数を使い切った先と、答えられなかった先は飛ばして、次に頼む。
 * 検索サービスの画面は読まない。機械のための入口（API）を持つサービスにだけ頼む。
 */
export class Search {
  readonly #providers: Provider[];
  readonly #store: Store;
  readonly #now: () => Date;

  constructor(providers: Provider[], store: Store, now = () => new Date()) {
    this.#providers = providers;
    this.#store = store;
    this.#now = now;
  }

  async find(query: Query, signal: AbortSignal): Promise<Answer<Found[]>> {
    const key = `search:found:${createHash("sha256").update(JSON.stringify([query.query, query.period, query.site])).digest("base64url")}`;
    const kept = await this.#store.get(key);
    if (kept !== null) return { ok: true, value: JSON.parse(kept) as Found[] };
    const found = await this.#ask(this.#providers, (provider) => provider.search(query, signal), signal);
    if (found.ok) await this.#store.set(key, JSON.stringify(found.value), REUSE_SECONDS);
    return found;
  }

  /** ページを代わりに読んでもらう。代わりに読める先がなければ null。 */
  async read(url: string, signal: AbortSignal): Promise<Answer<string> | null> {
    const readers = this.#providers.filter((provider) => provider.read);
    return readers.length === 0 ? null : this.#ask(readers, (provider) => provider.read!(url, signal), signal);
  }

  async #ask<T>(providers: Provider[], call: (provider: Provider) => Promise<Answer<T>>, signal: AbortSignal): Promise<Answer<T>> {
    let last: Answer<T> & { ok: false } = { ok: false, trouble: "spent" };
    for (const provider of providers) {
      const key = `search:used:${provider.name}:${this.#now().toISOString().slice(0, 7)}`;
      if ((await this.#store.get(`${key}:spent`)) !== null) continue;
      const count = await this.#store.increment(key, MONTH_SECONDS);
      if (count > provider.monthly) continue;
      const answer = await call(provider).catch((error): Answer<T> => {
        if (signal.aborted) throw error;
        return { ok: false, trouble: "failed", detail: error instanceof Error ? error.message : String(error) };
      });
      log.info("{provider} に頼んだ（今月 {count} 回目、上限 {monthly} 回）: {result}", { provider: provider.name, count, monthly: provider.monthly, result: answer.ok ? "ok" : answer.trouble });
      if (answer.ok) return answer;
      // ほかの所でも同じ鍵を使っていると、数えた数より先に使い切る。
      if (answer.trouble === "spent") await this.#store.set(`${key}:spent`, "1", MONTH_SECONDS);
      last = answer;
    }
    return last;
  }
}
