import { createHash } from "node:crypto";

const STYLE = `
:root { color-scheme: light dark; }
body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: light-dark(#fbfaf8, #17181a); color: light-dark(#23211d, #e8e6e1); font: 15px/1.7 system-ui, "Hiragino Sans", "Noto Sans JP", sans-serif; }
form { width: min(320px, 100vw - 48px); display: grid; gap: 12px; }
h1 { margin: 0; font-size: 20px; }
label { display: grid; gap: 4px; font-size: 13px; }
input, button { font: inherit; font-size: 16px; padding: 8px 12px; border: 1px solid light-dark(#dcd8cf, #383c41); border-radius: 6px; }
input { background: light-dark(#fff, #282b2f); color: inherit; }
button { border: 0; background: light-dark(#1f5f5b, #7cc4bd); color: light-dark(#fff, #10201f); cursor: pointer; }
:focus-visible { outline: 2px solid light-dark(#1f5f5b, #7cc4bd); outline-offset: 2px; }
p { margin: 0; color: light-dark(#a3341f, #f09a86); font-size: 13px; }
`;

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": [
    "default-src 'none'",
    `style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'`,
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
  // no-referrer だと、ブラウザはフォームの Origin を null にして送り、ほかのサイトからの操作と区別できない。
  "referrer-policy": "same-origin",
};

/** スクリプトを使わない、ログインの画面。next は safePath を通した値だけを渡す。name は入力された値なので、エスケープして入れる。 */
export function loginPage(status: number, next: string, name: string, error?: string): Response {
  return new Response(`<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ログイン - Du et Yourself</title>
<style>${STYLE}</style>
</head>
<body>
<form method="post" action="/auth/login">
<h1>Du et Yourself</h1>
<input type="hidden" name="next" value="${next}">
<label>ユーザー名<input name="username" value="${escape(name)}" autocomplete="username" autocapitalize="none" spellcheck="false" required${name ? "" : " autofocus"}></label>
<label>パスワード<input type="password" name="password" autocomplete="current-password" required${name ? " autofocus" : ""}></label>
${error ? `<p role="alert">${error}</p>\n` : ""}<button type="submit">ログイン</button>
</form>
</body>
</html>
`, { status, headers: HEADERS });
}

function escape(text: string): string {
  return text.slice(0, 100).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
