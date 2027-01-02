import { createHash } from "node:crypto";
import { enum as choice, int, object, string } from "zod";
import { defineTool, type SharedState, type ToolPlugin } from "@du-et-yourself/core/ports";
import { createReader, type Page, type Reader } from "./read.ts";
import { Search, type Provider, type Trouble } from "./search.ts";

export type SearchOptions = {
  /** 検索を頼む先。並べた順に頼む。 */
  providers: Provider[];
  /** 会話に出てきた URL と、月の回数を覚えておく。 */
  shared: SharedState;
  reader?: Reader;
};

/** 1 回に返すページの長さ。モデルに渡せる長さより短くして、途中を省かれないようにする。 */
const PAGE_CHARS = 10_000;
/** 覚えておく期間。会話を続けている間に消えたら、検索し直せばよい。 */
const SEEN_SECONDS = 7 * 24 * 60 * 60;
/** 読んだページを取っておく期間。続きを読む間に、ページが変わっても、読み直しにならない。 */
const PAGE_SECONDS = 15 * 60;
/** 1 つのページから覚える、リンクの数。 */
const MAX_LINKS = 300;

/** 長さの上限は、web_read が受け取れる長さ。相手が書いた長い文字の並びで、終わりの記号を探すのに時間を取られない。 */
const URLS = /https?:\/\/[^\s<>"'`\\^{|}[\]「」『』（）、。]{1,2000}/g;

const TROUBLES: Record<Trouble, string> = {
  spent: "今月の検索の枠を使い切りました。Web は調べられないと利用者に伝え、知っていることと、確かめていないことを分けて答えてください。",
  busy: "検索の回数が、短い間に多すぎました。1 分ほど待つか、ここまでに分かったことで答えてください。",
  key: "検索の鍵が正しくないので、Web は調べられません。利用者にそう伝えてください。",
  failed: "検索のサービスが答えませんでした。",
};

/**
 * Web を検索し、ページを読む。Web の道具を備えていないモデル（家の LLM など）のためのもの。
 *
 * 読めるのは、利用者が書いた URL と、検索の結果か読んだページに出てきた URL だけ。モデルが組み立てた URL は断る。
 * 悪意のあるページが、会話の中身を URL に付けて外へ送らせるのを防ぐため。
 */
export function search({ providers, shared, reader = createReader() }: SearchOptions): ToolPlugin {
  const web = new Search(providers, shared);
  const keyOf = (kind: "web" | "page", threadId: string, url: string) => `${kind}:${threadId}:${createHash("sha256").update(url).digest("base64url")}`;
  const seenKey = (threadId: string, url: string) => keyOf("web", threadId, sameOf(url));
  const remember = (threadId: string, urls: Iterable<string>) => Promise.all([...new Set(urls)].map((url) => shared.set(seenKey(threadId, url), "1", SEEN_SECONDS)));

  async function pageOf(url: string, threadId: string, signal: AbortSignal): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
    const key = keyOf("page", threadId, url);
    const kept = await shared.get(key);
    if (kept !== null) return { ok: true, text: kept };
    const direct = await reader.read(url, signal);
    let page: Page;
    if (direct.ok) page = direct.page;
    else {
      // 断られたページを、ほかの経路で読み直さない。画面をスクリプトで作るページだけ、代わりに読んでもらう。
      const other = direct.reason === "empty" ? await web.read(url, signal) : null;
      if (!other?.ok) return { ok: false, text: `読めませんでした: ${direct.text}` };
      page = { text: other.value, links: [] };
    }
    await remember(threadId, [...page.links, ...urlsIn(page.text)].slice(0, MAX_LINKS));
    await shared.set(key, page.text, PAGE_SECONDS);
    return { ok: true, text: page.text };
  }

  return {
    name: "search",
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
        async run(query, { threadId, signal }) {
          const found = await web.find(query, signal);
          if (!found.ok) return { ok: false, text: [TROUBLES[found.trouble], ...(found.trouble === "failed" && found.detail ? [found.detail] : [])].join("\n") };
          if (found.value.length === 0) return { ok: true, text: "見つかりませんでした。言葉を替えてください。" };
          await remember(threadId, found.value.map(({ url }) => url));
          return { ok: true, text: found.value.map(({ title, url, content }) => `## ${title}\n${url}\n${content.trim()}`).join("\n\n") };
        },
      }),
      defineTool({
        name: "web_read",
        description: "Web のページか PDF を 1 つ読み、本文を Markdown で返す。長いページは分けて返す。",
        input: object({
          url: string().max(2_000).describe("利用者が書いた URL か、web_search と web_read の結果にあった URL。1 文字も変えずに写す"),
          from: int().min(0).optional().describe("続きを読むとき、前の結果に書いてあった数"),
        }),
        approval: "run",
        async run({ url, from = 0 }, { threadId, signal, instructions }) {
          const known = (await shared.get(seenKey(threadId, url))) !== null || (await instructions()).some((text) => urlsIn(text).some((said) => sameOf(said) === sameOf(url)));
          if (!known) return { ok: false, text: "この URL は、利用者の指示にも、検索の結果にも、読んだページにもありません。URL を自分で作らず、web_search で探してください。" };
          const page = await pageOf(url, threadId, signal);
          if (!page.ok) return page;
          const { text } = page;
          if (from >= text.length && from > 0) return { ok: false, text: `このページは ${text.length} 文字なので、from はそれより小さくしてください。` };
          const end = from + PAGE_CHARS;
          return { ok: true, text: text.slice(from, end) + (end < text.length ? `\n\n（全部で ${text.length} 文字。続きは from に ${end} を渡す）` : "") };
        },
      }),
    ],
  };
}

/** 終わりの / だけが違う URL を、同じものとみなす。モデルが付けたり落としたりするうえ、これだけでは会話の中身を外へ送れない。 */
function sameOf(url: string): string {
  return url.endsWith("/") && !/[?#]/.test(url) ? url.slice(0, -1) : url;
}

/** 文の中の URL。文の区切りの記号は、URL に含めない。 */
function urlsIn(text: string): string[] {
  return [...text.matchAll(URLS)].map(([url]) => {
    const trimmed = url.replace(/[.,;:!?*\]]+$/, "");
    // Markdown の [名前](URL) の閉じかっこ。URL の中で開いたかっこは残す。
    return trimmed.endsWith(")") && !trimmed.includes("(") ? trimmed.replace(/\)+$/, "").replace(/[.,;:!?*]+$/, "") : trimmed;
  });
}
