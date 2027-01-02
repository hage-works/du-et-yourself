import { parentPort, workerData } from "node:worker_threads";
import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import Turndown from "turndown";
import type { Page } from "./read.ts";

/** ページの中身から、本文を Markdown で取り出す。read.ts が、別の Worker で動かす。 */

const MAX_LINKS = 300;
const MAX_CHARS = 400_000;
const MAX_PDF_PAGES = 200;
/** 本文だけを抜き出した結果が、ページ全体の文字のこれより少なければ、一覧や表のページとみて、全体を使う。 */
const ARTICLE_SHARE = 0.4;

const markdown = new Turndown({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-", hr: "---" });
// モデルが読むものなので、記号を打ち消さない。URL やコードが変わらないことのほうが大事。
markdown.escape = (text) => text;
markdown.addRule("link", {
  filter: (node) => node.nodeName === "A" && node.hasAttribute("href"),
  replacement: (content, node) => {
    const text = content.replace(/\s+/g, " ").trim();
    return text === "" ? "" : `[${text}](${node.getAttribute("href")})`;
  },
});
markdown.addRule("image", { filter: "img", replacement: (_content, node) => node.getAttribute("alt")?.trim() ?? "" });
markdown.addRule("cell", { filter: ["th", "td"], replacement: (content) => ` ${content.trim().replace(/\s*\n\s*/g, " ").replaceAll("|", "\\|")} |` });
markdown.addRule("row", {
  filter: "tr",
  replacement: (content, node) => {
    const table = node.closest("table");
    const first = table?.querySelector("tr") === node;
    return `\n|${content}${first ? `\n|${" --- |".repeat(node.children.length)}` : ""}`;
  },
});
markdown.addRule("table", { filter: "table", replacement: (content) => `\n\n${content.trim().replace(/\n{2,}/g, "\n")}\n\n` });
markdown.addRule("caption", { filter: "caption", replacement: (content) => `${content.trim()}\n` });

const length = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, "").length;

function fromHtml(body: Buffer, type: string, url: string): Page {
  const { document } = new JSDOM(body, { url, contentType: type }).window;
  const title = document.title.trim();
  for (const node of document.querySelectorAll("script, style, noscript, template, svg, iframe, [hidden], [aria-hidden=true]")) node.remove();
  const links = [...document.querySelectorAll("a[href]")] as HTMLAnchorElement[];
  for (const link of links) {
    // かっこをそのまま書くと、Markdown のリンクの終わりと見分けられない。
    const href = /^https?:$/.test(link.protocol) ? link.href.replaceAll("(", "%28").replaceAll(")", "%29") : null;
    if (href && !href.startsWith(`${url.split("#")[0]}#`)) link.setAttribute("href", href);
    else link.removeAttribute("href");
  }
  const whole = document.cloneNode(true) as Document;
  for (const node of whole.querySelectorAll("nav, header, footer, aside, form")) node.remove();
  const article = new Readability(document).parse();
  const content = article?.content && length(article.textContent) >= length(whole.body?.textContent) * ARTICLE_SHARE ? article.content : (whole.body?.innerHTML ?? "");
  const text = markdown.turndown(content).replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  const heading = title && text !== "" && !text.startsWith(`# ${title}`) ? `# ${title}\n\n` : "";
  return { text: heading + text, links: [...text.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map(([, href]) => href!) };
}

async function fromPdf(body: Buffer): Promise<Page> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await getDocument({ data: new Uint8Array(body), disableFontFace: true, verbosity: 0 }).promise;
  const pages: string[] = [];
  for (let number = 1; number <= Math.min(document.numPages, MAX_PDF_PAGES); number++) {
    const { items } = await (await document.getPage(number)).getTextContent();
    const text = items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("").trim();
    if (text) pages.push(`（${number} ページ）\n${text}`);
  }
  if (document.numPages > MAX_PDF_PAGES) pages.push(`（全部で ${document.numPages} ページ。ここまでを読んだ）`);
  return { text: pages.join("\n\n"), links: [] };
}

/** HTML でない文字。文字の種類は、見出し、なければ UTF-8、それで読めなければ日本の古い Web で多い Shift_JIS とみる。 */
function fromText(body: Buffer, type: string): Page {
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1];
  for (const [name, fatal] of [[charset ?? "utf-8", charset === undefined], ["shift_jis", false]] as const) {
    try {
      return { text: new TextDecoder(name, { fatal }).decode(body), links: [] };
    } catch {}
  }
  return { text: body.toString(), links: [] };
}

const { body, type, url } = workerData as { body: Uint8Array; type: string; url: string };
try {
  const bytes = Buffer.from(body);
  const page = /^application\/pdf\b/i.test(type) ? await fromPdf(bytes) : /^(text\/html|application\/xhtml\+xml)\b/i.test(type) ? fromHtml(bytes, type, url) : fromText(bytes, type);
  parentPort!.postMessage({ page: { text: page.text.slice(0, MAX_CHARS), links: page.links.slice(0, MAX_LINKS) } });
} catch (error) {
  parentPort!.postMessage({ error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
}
