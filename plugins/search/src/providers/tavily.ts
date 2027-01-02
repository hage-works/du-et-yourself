import type { Answer, Found, Provider } from "../search.ts";

export type TavilyOptions = {
  apiKey: string;
  monthly: number;
  /** テストで差し替える。 */
  api?: string;
};

const TIMEOUT_MS = 30_000;
const MAX_RESULTS = 8;

/** https://docs.tavily.com/documentation/api-reference/endpoint/search */
export function tavily({ apiKey, monthly, api = "https://api.tavily.com" }: TavilyOptions): Provider {
  async function call(path: string, body: object, signal: AbortSignal): Promise<Answer<any>> {
    const response = await fetch(`${api}/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    if (response.ok) return { ok: true, value: await response.json() };
    const detail = `${response.status} ${(await response.text()).slice(0, 300)}`;
    switch (response.status) {
      case 429: return { ok: false, trouble: "busy", detail };
      case 432: case 433: return { ok: false, trouble: "spent", detail };
      case 401: return { ok: false, trouble: "key", detail };
      default: return { ok: false, trouble: "failed", detail };
    }
  }

  return {
    name: "tavily",
    monthly,
    async search({ query, period, site }, signal) {
      const found = await call("search", { query, max_results: MAX_RESULTS, ...(period && { time_range: period }), ...(site && { include_domains: [site] }) }, signal);
      return found.ok ? { ok: true, value: (found.value.results as Found[]).map(({ title, url, content }) => ({ title, url, content })) } : found;
    },
    async read(url, signal) {
      const read = await call("extract", { urls: [url], format: "markdown" }, signal);
      if (!read.ok) return read;
      const [page] = read.value.results as { raw_content: string }[];
      return page ? { ok: true, value: page.raw_content } : { ok: false, trouble: "failed", detail: (read.value.failed_results as { error?: string }[] | undefined)?.[0]?.error };
    },
  };
}
