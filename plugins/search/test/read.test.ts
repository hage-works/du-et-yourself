import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { createReader, openPinned } from "../src/read.ts";
import { allowedBy } from "../src/robots.ts";
import { fakeWeb, type Reply } from "./web.ts";

const signal = new AbortController().signal;
const A = "https://a.example/";
const html = (body: string, head = "") => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

test("本文を、見出しとリンクと表を残した Markdown で返す。メニューとスクリプトは落とす", async (t) => {
  const long = "<p>これは本文の段落です。十分な長さの文を書いて、本文だと分かるようにします。続きもここに書いておきます。</p>".repeat(8);
  const { reader } = await fakeWeb(t, (url) => (url === A ? html(`
    <nav><a href="/menu">メニュー</a></nav>
    <article><h1>題</h1>${long}<p><a href="/next?a=1&b=2">次へ</a>、<a href="wiki_(x)">かっこ</a>、<a href="#top">上へ</a>、<a href="javascript:alert(1)">動く</a></p>
    <table><thead><tr><th>版</th><th>日付</th></tr></thead><tbody><tr><td>1.0</td><td>2026-12-01</td></tr></tbody></table>
    <pre><code>const a_b = 1;</code></pre></article><script>document.body.innerHTML = "書き換えた"</script><footer>著作権</footer>`, "<title>題</title>") : undefined));
  const result = await reader.read(A, signal);
  assert.ok(result.ok, JSON.stringify(result));
  const { text, links } = result.page;
  assert.match(text, /^# 題\n/);
  assert.match(text, /\[次へ\]\(https:\/\/a\.example\/next\?a=1&b=2\)、\[かっこ\]\(https:\/\/a\.example\/wiki_%28x%29\)、上へ、動く/);
  assert.match(text, /\| 版 \| 日付 \|\n\| --- \| --- \|\n\| 1\.0 \| 2026-12-01 \|/);
  assert.match(text, /```\nconst a_b = 1;\n```/);
  assert.doesNotMatch(text, /メニュー|書き換えた|著作権/);
  assert.deepEqual(links, ["https://a.example/next?a=1&b=2", "https://a.example/wiki_%28x%29"]);
});

test("一覧のページは、本文らしい一部だけでなく、全体を返す", async (t) => {
  const { reader } = await fakeWeb(t, (url) => (url === A ? html(`<ul>${Array.from({ length: 30 }, (_, index) => `<li><a href="/v/${index}">版 ${index}</a></li>`).join("")}</ul>`) : undefined));
  const result = await reader.read(A, signal);
  assert.ok(result.ok);
  assert.match(result.page.text, /版 0\]/);
  assert.match(result.page.text, /版 29\]/);
  assert.equal(result.page.links.length, 30);
});

test("Shift_JIS のページと、圧縮したページと、HTML でない文字を読む", async (t) => {
  // 「日本語」を Shift_JIS で書いたもの。
  const sjis = Buffer.concat([Buffer.from('<meta charset="shift_jis"><p>'), Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]), Buffer.from("</p>")]);
  const replies: Record<string, Reply> = {
    [`${A}sjis`]: { type: "text/html", body: sjis },
    [`${A}gzip`]: { headers: { "content-encoding": "gzip" }, body: gzipSync("<p>縮めた</p>") },
    [`${A}br`]: { headers: { "content-encoding": "br" }, body: brotliCompressSync("<p>縮めた</p>") },
    [`${A}json`]: { type: "application/json", body: '{"a": "b_c"}' },
  };
  const { reader } = await fakeWeb(t, (url) => replies[url]);
  const text = async (path: string) => { const result = await reader.read(A + path, signal); return result.ok ? result.page.text : result; };
  assert.equal(await text("sjis"), "日本語");
  assert.equal(await text("gzip"), "縮めた");
  assert.equal(await text("br"), "縮めた");
  assert.equal(await text("json"), '{"a": "b_c"}');
});

test("PDF の文字を読む", async (t) => {
  const { reader } = await fakeWeb(t, (url) => (url === `${A}x.pdf` ? { type: "application/pdf", body: pdf("Hello PDF") } : undefined));
  assert.deepEqual(await reader.read(`${A}x.pdf`, signal), { ok: true, page: { text: "（1 ページ）\nHello PDF", links: [] } });
});

test("家の中とクラスタの中へは、名前でも、転送でも届かない", async (t) => {
  const addresses: Record<string, string> = { "a.example": "93.184.215.14", "router.example": "192.168.1.1", "redis.default.svc": "10.96.0.10", "meta.example": "169.254.169.254" };
  const { reader, seen } = await fakeWeb(t, (url) => {
    const to = new URL(url).searchParams.get("to");
    return to ? { status: 302, headers: { location: to } } : undefined;
  }, { resolve: async (host) => [{ address: addresses[host]!, family: 4 }] });
  for (const host of ["router.example", "redis.default.svc", "meta.example"]) {
    for (const url of [`https://${host}/`, `${A}?to=https://${host}/`, `${A}?to=//${host}/x`]) {
      const result = await reader.read(url, signal);
      assert.ok(!result.ok && /家の中/.test(result.text), `${url}: ${JSON.stringify(result)}`);
    }
  }
  for (const url of ["http://192.168.1.1/", "http://2130706433/", "http://[::1]/", "https://a.example:8443/", "https://u:p@a.example/", "file:///etc/passwd"]) {
    assert.equal((await reader.read(url, signal) as { reason: string }).reason, "refused", url);
    const moved = await reader.read(`${A}?to=${encodeURIComponent(url)}`, signal);
    assert.ok(!moved.ok && /^転送先を読めません/.test(moved.text), `${url}: ${JSON.stringify(moved)}`);
  }
  assert.ok(seen.every(({ url }) => url.startsWith(A)));
});

test("公開の IPv6 アドレスしかない名前には、つながない", async (t) => {
  const { reader, seen } = await fakeWeb(t, () => "x", { resolve: async () => [{ address: "2001:db8::1", family: 6 }] });
  const result = await reader.read(A, signal);
  assert.ok(!result.ok && /IPv4/.test(result.text));
  assert.equal(seen.length, 0);
});

test("robots.txt で断られたページと、断りの返事は、読まずに伝える。robots.txt は 1 時間使い回す", async (t) => {
  let now = 0;
  const robots: Record<string, Reply> = {
    "https://a.example/robots.txt": { type: "text/plain", body: "User-agent: *\nDisallow: /private" },
    "https://down.example/robots.txt": { status: 503 },
    "https://a.example/blocked": { status: 403, body: "no" },
  };
  const { reader, seen } = await fakeWeb(t, (url) => robots[url] ?? "<p>本文</p>", { now: () => now });
  const reason = async (url: string) => { const result = await reader.read(url, signal); return result.ok ? "ok" : result.reason; };
  assert.equal(await reason(`${A}private/x`), "refused");
  assert.equal(await reason("https://down.example/"), "refused");
  assert.equal(await reason(`${A}blocked`), "refused");
  assert.equal(await reason(`${A}open`), "ok");
  assert.deepEqual(seen.map(({ url }) => url), ["https://a.example/robots.txt", "https://down.example/robots.txt", `${A}blocked`, `${A}open`]);
  assert.match(seen[0]!.headers["user-agent"]!, /du-et-yourself/);
  assert.equal(seen[0]!.headers.cookie, undefined);
  now = 60 * 60 * 1_000;
  await reason(`${A}open`);
  assert.equal(seen.at(-2)!.url, "https://a.example/robots.txt");
});

test("読めないものを、理由を分けて伝える", async (t) => {
  const replies: Record<string, Reply> = {
    [`${A}script`]: html('<div id="root"></div><script>render()</script>', "<title>アプリ</title>"),
    [`${A}image`]: { type: "image/png", body: "x" },
    [`${A}big`]: { headers: { "content-encoding": "gzip" }, body: gzipSync(Buffer.alloc(11 * 1024 * 1024)) },
    [`${A}loop`]: { status: 302, headers: { location: "/loop" } },
    [`${A}pdf`]: { type: "application/pdf", body: "壊れた PDF" },
  };
  const { reader } = await fakeWeb(t, (url) => replies[url]);
  for (const [path, reason, text] of [
    ["script", "empty", /文字がありません/], ["image", "failed", /文字のページではない/], ["big", "failed", /大きすぎます/], ["loop", "failed", /転送が多すぎ/], ["pdf", "failed", /取り出せません/], ["none", "failed", /404/],
  ] as const) {
    const result = await reader.read(A + path, signal);
    assert.ok(!result.ok && result.reason === reason && text.test(result.text), `${path}: ${JSON.stringify(result)}`);
  }
});

test("利用者が止めたら、読むのもやめる", async (t) => {
  const { reader } = await fakeWeb(t, () => "<p>x</p>");
  await assert.rejects(reader.read(A, AbortSignal.abort()));
});

test("調べておいたアドレスへつなぎ、証明書は名前で確かめる", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "read-"));
  t.after(() => rmSync(dir, { recursive: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=pinned.example", "-addext", "subjectAltName=DNS:pinned.example", "-keyout", join(dir, "key"), "-out", join(dir, "cert")], { stdio: "ignore" });
  const ca = readFileSync(join(dir, "cert"), "utf8");
  const server = createServer({ key: readFileSync(join(dir, "key")), cert: ca }, (req, res) => res.end(req.headers.host));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const options = { headers: {}, signal, port: (server.address() as AddressInfo).port, ca };
  const local = [{ address: "127.0.0.1", family: 4 }];
  const response = await openPinned(new URL("https://pinned.example/"), local, options);
  assert.equal((await response.toArray()).join(""), "pinned.example");
  await assert.rejects(openPinned(new URL("https://other.example/"), local, options), /つながりません/);
});

test("手を加えずに使うと、この機械には届かない", async () => {
  const result = await createReader().read("https://localhost/", signal);
  assert.ok(!result.ok && /家の中/.test(result.text));
});

test("robots.txt は、いちばん長く当てはまる行に従う", () => {
  const rules = "User-agent: bot-a\nUser-agent: du-et-yourself\nDisallow: /a # 説明\nAllow: /a/b\n\nUser-agent: *\nDisallow: /";
  assert.deepEqual(["/", "/a", "/a/c", "/a/b/c"].map((path) => allowedBy(rules, "du-et-yourself", path)), [true, false, false, true]);
  assert.equal(allowedBy(rules, "other", "/x"), false);
  assert.equal(allowedBy("User-agent: *\nDisallow:", "x", "/a"), true);
  const star = "user-agent: *\ndisallow: /*.pdf$\ndisallow: /x*y";
  assert.deepEqual(["/a.pdf", "/a.pdf?b", "/x1y2", "/xz"].map((path) => allowedBy(star, "x", path)), [false, true, false, true]);
  // 長い行と、* を並べた行で、止まらない。
  assert.equal(allowedBy(`user-agent: *\ndisallow:${" ".repeat(400_000)}/a b`, "x", "/a"), true);
  assert.equal(allowedBy(`user-agent: *\ndisallow: /${"*a".repeat(200)}$`, "x", `/${"a".repeat(2_000)}b`), true);
});

/** 1 ページに 1 行だけ書いた PDF。 */
function pdf(text: string): Buffer {
  const content = `BT /F1 24 Tf 72 700 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => { const at = out.length; out += `${index + 1} 0 obj\n${object}\nendobj\n`; return at; });
  const start = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return Buffer.from(out, "latin1");
}
