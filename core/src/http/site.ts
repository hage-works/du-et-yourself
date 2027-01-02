import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";

/** 書き出した画面のファイルを返す。なければ null。 */
export type Site = (request: Request, pathname: string) => Response | null;

type File = { bytes: Uint8Array<ArrayBuffer>; headers: Record<string, string> };

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

/**
 * Next.js が書き出したファイル（web/out）を読み込む。
 * 起動時にすべて読むので、要求のパスでファイルを探しに行くことはない。
 */
export async function loadSite(directory: string): Promise<Site> {
  const files = new Map<string, File>();
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const bytes = new Uint8Array(await readFile(path));
    const name = `/${relative(directory, path).split(sep).join("/")}`;
    files.set(name, { bytes, headers: headersFor(name, bytes) });
  }
  if (!files.has("/index.html")) throw new Error(`${directory} に画面のファイルがありません`);

  return (request, pathname) => {
    const file = files.get(fileFor(pathname));
    if (!file) return null;
    if (request.headers.get("if-none-match") === file.headers.etag) return new Response(null, { status: 304, headers: file.headers });
    return new Response(file.bytes, { headers: file.headers });
  };
}

/** URL のパスを、書き出したファイルの名前に読み替える。会話とチャンネルの ID は、ブラウザが URL から読む。 */
export function fileFor(pathname: string): string {
  if (pathname === "/") return "/index.html";
  const path = pathname.replace(/^\/(chat|channel)\/[0-9a-f-]{36}(?=$|\.txt$|\/__next)/, "/$1");
  return extname(path) === "" ? `${path}.html` : path;
}

function headersFor(name: string, bytes: Uint8Array): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": CONTENT_TYPES[extname(name)] ?? "application/octet-stream",
    // _next/static の名前には中身のハッシュが入るので、変わらない。ほかは毎回確かめる。
    "cache-control": name.startsWith("/_next/static/") ? "public, max-age=31536000, immutable" : "no-cache",
    etag: `"${createHash("sha256").update(bytes).digest("base64url")}"`,
  };
  if (extname(name) === ".html") headers["content-security-policy"] = pagePolicy(new TextDecoder().decode(bytes));
  return headers;
}

/** 画面で動かしてよいのは、書き出したファイルと、HTML に元から書いてあるスクリプトだけ。 */
export function pagePolicy(html: string): string {
  const hashes = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
    ([, script]) => `'sha256-${createHash("sha256").update(script!).digest("base64")}'`,
  );
  return [
    "default-src 'none'",
    ["script-src 'self'", ...new Set(hashes)].join(" "),
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
