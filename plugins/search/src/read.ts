import type { LookupAddress } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request, type RequestOptions } from "node:https";
import { Worker } from "node:worker_threads";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { publicAddresses } from "@du-et-yourself/core/net";
import { allowedBy } from "./robots.ts";

/** 名乗る名前。robots.txt でも、この名前で断れる。 */
const NAME = "du-et-yourself";
const AGENT = `Mozilla/5.0 (compatible; ${NAME})`;
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const MAX_BYTES = 10 * 1024 * 1024;
const ROBOTS_BYTES = 500 * 1024;
const ROBOTS_MS = 60 * 60 * 1_000;
/** 本文を取り出すのにかけてよい時間と、メモリ。 */
const EXTRACT_MS = 20_000;
const EXTRACT_MB = 384;
/** 同時に取り出すページの数。1 つの Pod のメモリを、ページの読み込みだけで使い切らない。 */
const MAX_EXTRACTING = 2;

export type Page = { text: string; links: string[] };

/** empty は、読めたが文字がなかったこと。画面をスクリプトで作るページがこうなる。 */
export type ReadResult = { ok: true; page: Page } | { ok: false; reason: "refused" | "empty" | "failed"; text: string };

export type Open = (url: URL, addresses: LookupAddress[], options: { headers: Record<string, string>; signal: AbortSignal }) => Promise<IncomingMessage>;

export type ReaderOptions = {
  /** テストで差し替える。 */
  resolve?: (host: string) => Promise<LookupAddress[]>;
  open?: Open;
  now?: () => number;
};

class Unreadable extends Error {
  readonly reason: "refused" | "empty" | "failed";
  constructor(reason: "refused" | "empty" | "failed", message: string) {
    super(message);
    this.reason = reason;
  }
}

/**
 * ページを、ほかのサービスを通さずに直接読む。
 *
 * 家の中とクラスタの中へは届かない。名前を 1 度だけ調べ、公開のアドレスだけにつなぐ。転送されるたびに、同じ確かめをする。
 * つなぐのは HTTPS だけ。http の URL も HTTPS で読む。
 * ページの持ち主が断ったとき（robots.txt、401、403 など）は、ほかの経路で読み直さない。
 */
export function createReader({ resolve, open = openPinned, now = Date.now }: ReaderOptions = {}) {
  const robots = new Map<string, { text: string | null; until: number }>();
  let extracting = 0;
  const waiting: (() => void)[] = [];

  async function get(url: URL, signal: AbortSignal, accept: string): Promise<IncomingMessage> {
    // 家の機械は、公開の IPv6 アドレスを持っていることがあり、アドレスだけでは家の中と見分けられない。IPv4 だけを使う。
    const addresses = (await publicAddresses(url.hostname, resolve)).filter(({ family }) => family === 4);
    if (addresses.length === 0) throw new Unreadable("failed", `${url.hostname} に IPv4 のアドレスがないので、つなげません。`);
    return open(url, addresses, { headers: { "user-agent": AGENT, accept, "accept-language": "ja,en;q=0.8", "accept-encoding": "gzip, br" }, signal });
  }

  async function follow(start: URL, signal: AbortSignal, accept: string, check: (url: URL) => Promise<void>): Promise<{ url: URL; response: IncomingMessage }> {
    let url = start;
    for (let count = 0; count <= MAX_REDIRECTS; count++) {
      await check(url);
      const response = await get(url, signal, accept);
      const next = [301, 302, 303, 307, 308].includes(response.statusCode!) ? response.headers.location : undefined;
      if (next === undefined) return { url, response };
      response.destroy();
      const target = URL.parse(next, url);
      const reason = target ? refusal(target) : "転送先の URL が正しくありません。";
      if (reason !== null) throw new Unreadable("refused", `転送先を読めません: ${reason}`);
      url = secure(target!);
    }
    throw new Unreadable("failed", "転送が多すぎます。");
  }

  async function checkRobots(url: URL, signal: AbortSignal): Promise<void> {
    let kept = robots.get(url.host);
    if (!kept || kept.until <= now()) {
      const { response } = await follow(new URL("/robots.txt", url), signal, "text/plain", async () => {});
      const status = response.statusCode!;
      // 書いていなければ（4xx）読んでよい。サーバーが答えられないとき（5xx）は、断られたものとして扱う（RFC 9309 の 2.3.1）。
      const text = status < 300 ? (await bodyOf(response, ROBOTS_BYTES, true)).toString() : status < 500 ? "" : null;
      if (status >= 300) response.destroy();
      kept = { text, until: now() + ROBOTS_MS };
      if (robots.size >= 500) robots.delete(robots.keys().next().value!);
      robots.set(url.host, kept);
    }
    if (kept.text === null || !allowedBy(kept.text, NAME, url.pathname + url.search)) {
      throw new Unreadable("refused", `${url.hostname} は、機械がこのページを読むことを断っています（robots.txt）。ほかのサイトを探してください。`);
    }
  }

  async function extract(body: Buffer, type: string, url: string, signal: AbortSignal): Promise<Page> {
    if (extracting >= MAX_EXTRACTING) await new Promise<void>((done) => waiting.push(done));
    else extracting++;
    try {
      return await extractIn(new Worker(new URL("./extract.ts", import.meta.url), {
        workerData: { body, type, url }, env: {}, resourceLimits: { maxOldGenerationSizeMb: EXTRACT_MB }, stdout: true, stderr: true,
      }), signal);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else extracting--;
    }
  }

  return {
    async read(value: string, outer: AbortSignal): Promise<ReadResult> {
      const parsed = URL.parse(value);
      const reason = parsed ? refusal(parsed) : "URL の形ではありません。";
      if (reason !== null) return { ok: false, reason: "refused", text: reason };
      const signal = AbortSignal.any([outer, AbortSignal.timeout(TIMEOUT_MS)]);
      try {
        const { url, response } = await follow(secure(parsed!), signal, "text/html,application/xhtml+xml,application/pdf,text/*;q=0.9,application/json;q=0.8", (next) => checkRobots(next, signal));
        const status = response.statusCode!;
        if (status >= 300) {
          response.destroy();
          if ([401, 402, 403, 407, 429, 451].includes(status)) throw new Unreadable("refused", `${url.hostname} に断られました（${status}）。ほかのサイトを探してください。`);
          throw new Unreadable("failed", status === 404 || status === 410 ? `ページがありません（${status}）。` : `${url.hostname} が ${status} を返しました。`);
        }
        const type = response.headers["content-type"] ?? "text/html";
        if (!/^(text\/|application\/(xhtml\+xml|pdf|json|xml|[\w.-]+\+(json|xml))\b)/i.test(type)) {
          response.destroy();
          throw new Unreadable("failed", `文字のページではないので読めません（${type.slice(0, 80)}）。`);
        }
        const page = await extract(await bodyOf(response, MAX_BYTES), type, url.href, outer);
        if (page.text.trim() === "") throw new Unreadable("empty", "このページには、文字がありませんでした。");
        return { ok: true, page };
      } catch (error) {
        if (outer.aborted) throw error;
        if (error instanceof Unreadable) return { ok: false, reason: error.reason, text: error.message };
        const text = signal.aborted ? "時間がかかりすぎたので、やめました。" : error instanceof Error ? error.message : String(error);
        return { ok: false, reason: "failed", text };
      }
    },
  };
}

export type Reader = ReturnType<typeof createReader>;

/** 読まない URL なら、その理由。 */
export function refusal(url: URL): string | null {
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return "http か https の URL ではありません。";
  if (url.port || /^[\d.]+$|^\[/.test(url.hostname)) return "IP アドレスとポート番号を書いた URL は読めません。";
  return null;
}

function secure(url: URL): URL {
  const copy = new URL(url);
  copy.protocol = "https:";
  copy.hash = "";
  return copy;
}

/** 調べておいたアドレスのどれかへつなぐ。名前を調べ直さないので、後から家の中を指すように変えられても影響しない。 */
export function openPinned(url: URL, addresses: LookupAddress[], { headers, signal, port = 443, ca }: Parameters<Open>[2] & { port?: number; ca?: string }): Promise<IncomingMessage> {
  const options: RequestOptions = {
    host: url.hostname, servername: url.hostname, port, path: url.pathname + url.search, headers: { host: url.host, ...headers }, agent: false, signal, ca,
    lookup: (_name, _options, answer) => answer(null, addresses),
  };
  return new Promise((done, fail) => {
    request(options, done).on("error", (error: Error & { errors?: Error[] }) => fail(new Error(`${url.hostname} につながりません（${(error.errors ?? [error]).map(({ message }) => message).join("、")}）。`))).end();
  });
}

/** 中身を、大きさの上限まで読む。圧縮してあるものは、広げた後の大きさで数える。 */
async function bodyOf(response: IncomingMessage, limit: number, cut = false): Promise<Buffer> {
  const encoding = response.headers["content-encoding"]?.trim().toLowerCase() ?? "identity";
  const unzip = { gzip: createGunzip, "x-gzip": createGunzip, br: createBrotliDecompress, deflate: createInflate }[encoding];
  if (!unzip && encoding !== "identity") throw new Unreadable("failed", `知らない圧縮の形です（${encoding.slice(0, 40)}）。`);
  const stream = unzip ? response.pipe(unzip()) : response;
  if (stream !== response) response.on("error", (error) => stream.destroy(error));
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of stream as AsyncIterable<Buffer>) {
      parts.push(part);
      size += part.length;
      if (size <= limit) continue;
      if (cut) break;
      throw new Unreadable("failed", `ページが大きすぎます（${limit / 1024 / 1024} MB まで）。`);
    }
  } finally {
    response.destroy();
  }
  return Buffer.concat(parts).subarray(0, limit);
}

/** 本文を取り出す Worker を待つ。終わらなければ、Worker ごと止める。鍵の入った環境変数は渡していない。 */
async function extractIn(worker: Worker, outer: AbortSignal): Promise<Page> {
  const signal = AbortSignal.any([outer, AbortSignal.timeout(EXTRACT_MS)]);
  try {
    return await new Promise<Page>((done, fail) => {
      worker.once("message", (answer: { page: Page } | { error: string }) => ("page" in answer ? done(answer.page) : fail(new Unreadable("failed", `本文を取り出せませんでした（${answer.error}）。`))));
      worker.once("error", (error: Error) => fail(new Unreadable("failed", `本文を取り出せませんでした（${error.message}）。`)));
      worker.once("exit", () => fail(new Unreadable("failed", "本文を取り出せませんでした。")));
      signal.addEventListener("abort", () => fail(new Unreadable("failed", "本文を取り出すのに時間がかかりすぎたので、やめました。")), { once: true });
    });
  } finally {
    await worker.terminate();
  }
}
