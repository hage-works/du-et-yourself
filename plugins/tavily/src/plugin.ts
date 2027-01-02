import { createHash } from "node:crypto";
import { enum as choice, int, object, string } from "zod";
import { defineTool, type SharedState, type ToolOutput, type ToolPlugin } from "@du-et-yourself/core/ports";

export type TavilyOptions = {
  apiKey: string;
  /** 会話に出てきた URL を覚えておく。 */
  shared: SharedState;
  /** テストで差し替える。 */
  api?: string;
};

const TIMEOUT_MS = 60_000;
const MAX_RESULTS = 8;
/** 1 回に返すページの長さ。モデルに渡せる長さより短くして、途中を省かれないようにする。 */
const PAGE_CHARS = 10_000;
/** 覚えておく期間。会話を続けている間に消えたら、検索し直せばよい。 */
const SEEN_SECONDS = 7 * 24 * 60 * 60;
/** 1 つのページから覚える、リンクの数。 */
const MAX_LINKS = 300;

const URLS = /https?:\/\/[^\s<>"'`\\^{|}[\]「」『』（）、。]+/g;

/**
 * Tavily の API で、Web を検索し、ページを読む。Web の道具を備えていないモデル（家の LLM など）のためのもの。
 *
 * 読めるのは、利用者が書いた URL と、検索の結果か読んだページに出てきた URL だけ。モデルが組み立てた URL は断る。
 * 悪意のあるページが、会話の中身を URL に付けて外へ送らせるのを防ぐため。
 */
export function tavily({ apiKey, shared, api = "https://api.tavily.com" }: TavilyOptions): ToolPlugin {
  const keyOf = (threadId: string, url: string) => `web:${threadId}:${createHash("sha256").update(url).digest("base64url")}`;
  const remember = (threadId: string, urls: Iterable<string>) => Promise.all([...new Set(urls)].map((url) => shared.set(keyOf(threadId, url), "1", SEEN_SECONDS)));

  async function call(path: string, body: object, signal: AbortSignal): Promise<{ ok: true; value: any } | (ToolOutput & { ok: false })> {
    const response = await fetch(`${api}/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    if (response.ok) return { ok: true, value: await response.json() };
    const text = (await response.text()).slice(0, 500);
    switch (response.status) {
      case 429: return { ok: false, text: "検索の回数が、短い間に多すぎました。1 分ほど待つか、ここまでに分かったことで答えてください。" };
      case 432: case 433: return { ok: false, text: "今月の検索の枠を使い切りました。Web は調べられないと利用者に伝え、知っていることと、確かめていないことを分けて答えてください。" };
      case 401: return { ok: false, text: "検索の鍵が正しくないので、Web は調べられません。利用者にそう伝えてください。" };
      default: return { ok: false, text: `検索のサービスが ${response.status} を返しました。\n${text}` };
    }
  }

  return {
    name: "tavily",
    standsInFor: "web",
    guide: `Web の調べ方（web_search、web_read）:
- 今の情報や、確かでない事実を聞かれたら、web_search で探し、必要なら web_read でページを読んでから答える。調べなくても答えられることは調べない。
- 検索の言葉に、利用者との会話の中身を必要以上に入れない。
- 結果が足りなければ、言葉を替えるか、英語でも探す。
- 調べて答えたときは、もとにしたページの URL を答えに書く。`,
    tools: [
      defineTool({
        name: "web_search",
        description: "Web を検索する。題名、URL、本文の関係のある部分を返す。",
        input: object({
          query: string().min(1).max(400).describe("検索の言葉。1 つのことだけを聞く"),
          period: choice(["day", "week", "month", "year"]).optional().describe("この期間に出たものだけを探す"),
          site: string().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i).optional().describe("このサイトの中だけを探す。例: nodejs.org"),
        }),
        approval: "run",
        async run({ query, period, site }, { threadId, signal }) {
          const found = await call("search", {
            query, max_results: MAX_RESULTS, ...(period && { time_range: period }), ...(site && { include_domains: [site] }),
          }, signal);
          if (!found.ok) return found;
          const results = found.value.results as { title: string; url: string; content: string }[];
          if (results.length === 0) return { ok: true, text: "見つかりませんでした。言葉を替えてください。" };
          await remember(threadId, results.map(({ url }) => url));
          return { ok: true, text: results.map(({ title, url, content }) => `## ${title}\n${url}\n${content.trim()}`).join("\n\n") };
        },
      }),
      defineTool({
        name: "web_read",
        description: "Web のページを 1 つ読み、本文を Markdown で返す。長いページは分けて返す。",
        input: object({
          url: string().max(2_000).describe("利用者が書いた URL か、web_search と web_read の結果にあった URL。1 文字も変えずに写す"),
          from: int().min(0).optional().describe("続きを読むとき、前の結果に書いてあった数"),
        }),
        approval: "run",
        async run({ url, from = 0 }, { threadId, signal, instructions }) {
          const reason = refusal(url);
          if (reason !== null) return { ok: false, text: reason };
          const known = (await shared.get(keyOf(threadId, url))) !== null || (await instructions()).some((text) => urlsIn(text).includes(url));
          if (!known) return { ok: false, text: "この URL は、利用者の指示にも、検索の結果にも、読んだページにもありません。URL を自分で作らず、web_search で探してください。" };
          const read = await call("extract", { urls: [url], format: "markdown" }, signal);
          if (!read.ok) return read;
          const [page] = read.value.results as { raw_content: string }[];
          if (!page) return { ok: false, text: `読めませんでした: ${(read.value.failed_results as { error?: string }[] | undefined)?.[0]?.error ?? "理由は分かりません"}` };
          const text = page.raw_content;
          await remember(threadId, urlsIn(text).slice(0, MAX_LINKS));
          if (from >= text.length && from > 0) return { ok: false, text: `このページは ${text.length} 文字なので、from はそれより小さくしてください。` };
          const end = from + PAGE_CHARS;
          return { ok: true, text: text.slice(from, end) + (end < text.length ? `\n\n（全部で ${text.length} 文字。続きは from に ${end} を渡す）` : "") };
        },
      }),
    ],
  };
}

/** 文の中の URL。文の区切りの記号は、URL に含めない。 */
function urlsIn(text: string): string[] {
  return [...text.matchAll(URLS)].map(([url]) => {
    const trimmed = url.replace(/[.,;:!?*\]]+$/, "");
    // Markdown の [名前](URL) の閉じかっこ。URL の中で開いたかっこは残す。
    return trimmed.endsWith(")") && !trimmed.includes("(") ? trimmed.replace(/\)+$/, "").replace(/[.,;:!?*]+$/, "") : trimmed;
  });
}

function refusal(value: string): string | null {
  const url = URL.parse(value);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return "http か https の URL ではありません。";
  if (url.port || /^[\d.]+$|^\[/.test(url.hostname)) return "IP アドレスとポート番号を書いた URL は読めません。";
  return null;
}
