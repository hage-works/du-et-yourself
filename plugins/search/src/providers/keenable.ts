import type { Answer, Found, Provider } from "../search.ts";

export type KeenableOptions = {
  apiKey: string;
  monthly: number;
  /** テストで差し替える。 */
  api?: string;
};

const TIMEOUT_MS = 30_000;
const MAX_RESULTS = 8;
const SNIPPET_CHARS = 800;
const PERIODS = { day: "1d", week: "1w", month: "1mo", year: "1y" } as const;

/** https://docs.keenable.ai/api-reference/search */
export function keenable({ apiKey, monthly, api = "https://api.keenable.ai" }: KeenableOptions): Provider {
  async function call(path: string, body: object, signal: AbortSignal): Promise<Answer<any>> {
    const response = await fetch(`${api}/v1/${path}`, {
      method: "POST",
      headers: { "x-api-key": apiKey, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    if (response.ok) return { ok: true, value: await response.json() };
    const detail = `${response.status} ${(await response.text()).slice(0, 300)}`;
    switch (response.status) {
      case 402: return { ok: false, trouble: "spent", detail };
      case 429: return { ok: false, trouble: "busy", detail };
      case 401: case 403: return { ok: false, trouble: "key", detail };
      default: return { ok: false, trouble: "failed", detail };
    }
  }

  return {
    name: "keenable",
    monthly,
    async search({ query, period, site }, signal) {
      const found = await call("search", {
        query, max_results: MAX_RESULTS, snippet_max_length: SNIPPET_CHARS,
        // Keenable が自分で作る結果は、URL が 1 日で切れて出典にならない。
        disable_cards: true,
        ...(period && { published_after: PERIODS[period] }), ...(site && { site }),
      }, signal);
      if (!found.ok) return found;
      const results = found.value.results as { title: string; url: string; snippet?: string; published_at?: string }[];
      return { ok: true, value: results.map(({ title, url, snippet = "", published_at: published }): Found => ({ title, url, content: published ? `（${published.slice(0, 10)} 公開）${snippet}` : snippet })) };
    },
    async read(url, signal) {
      const read = await call("fetch", { urls: [url] }, signal);
      if (!read.ok) return read;
      const [page] = read.value.results as { status: string; content?: string }[];
      return page?.content ? { ok: true, value: page.content } : { ok: false, trouble: "failed", detail: page?.status };
    },
  };
}
