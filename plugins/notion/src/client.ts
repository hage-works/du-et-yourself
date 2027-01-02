import type { ToolOutput } from "@du-et-yourself/core/ports";

const TIMEOUT_MS = 60_000;
/** 混んでいると言われたとき、言われた秒数を待ってやり直す回数と、待つ上限。 */
const MAX_RETRIES = 2;
const MAX_WAIT_MS = 30_000;

/** Notion に断られた。行われていないことは分かっている。 */
export class NotionError extends Error {
  readonly code: string;

  constructor(status: number, { code = "", message = "" }: { code?: string; message?: string }) {
    super(`Notion が ${status} を返しました。${code === "object_not_found" ? "ないか、この接続に見せていないページです。" : ""}\n${message}`);
    this.code = code;
  }
}

export type Call = (method: "GET" | "POST" | "PATCH", path: string, signal: AbortSignal, body?: object) => Promise<any>;

/** Notion の REST API を呼ぶ。断られたら NotionError、行われたかどうか分からなければ、ほかの例外を投げる。 */
export function client(token: string, api: string): Call {
  return async (method, path, signal, body) => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${api}/v1/${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "notion-version": "2026-03-11", ...(body && { "content-type": "application/json" }) },
        ...(body && { body: JSON.stringify(body) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      const text = await response.text();
      if (response.ok) return JSON.parse(text);
      if (response.status === 429 && attempt < MAX_RETRIES) {
        const waitMs = Math.min(Number(response.headers.get("retry-after") ?? 1) * 1_000 || 1_000, MAX_WAIT_MS);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        signal.throwIfAborted();
        continue;
      }
      if (response.status >= 500) throw new Error(`Notion が ${response.status} を返しました`);
      let reason: { code?: string; message?: string };
      try { reason = JSON.parse(text); } catch { reason = { message: text.slice(0, 500) }; }
      throw new NotionError(response.status, reason);
    }
  };
}

/** 断られたことを、モデルに渡す結果にする。 */
export async function orRefusal(run: () => Promise<ToolOutput>): Promise<ToolOutput> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof NotionError) return { ok: false, text: error.message };
    throw error;
  }
}

/** ID か、Notion の URL から、ID を取り出す。 */
export function idOf(value: string): string | null {
  const given = value.trim().replace(/^collection:\/\//, "");
  // URL では、? の後ろに別のもの（ビューなど）の ID が付く。
  const text = (URL.parse(given)?.pathname ?? given).replaceAll("-", "");
  const hex = /([0-9a-f]{32})\/?$/i.exec(text)?.[1]?.toLowerCase();
  return hex ? hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5") : null;
}
