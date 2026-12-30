# 画面

Next.js の静的書き出し（`output: "export"`）で作った、会話の画面です。書き出したファイルは Orchestrator が配信します。画面のための Pod や Nginx はありません。

## しくみ

- [`lib/replica.ts`](lib/replica.ts) が、Redis の写しを TanStack DB の表として持ちます。画面の部品はこの写しだけを読みます。
- 写しは `/api/changes` から届いた順に当てます。切れたら最後の通し番号からつなぎ直し、続きを出せないときは全体を取り直します。
- 送った指示は、Orchestrator が Redis のディスクに残ったと確かめるまで「送信中」と出し、確かめた後に「記録済み」と出します。
- 会話の ID は、書き出した HTML には入っていません。ブラウザで動き始めるまでは仮の表示を出し、ID は URL から読みます。

## 開発

`pnpm run dev` は画面だけを動かし、`/api` にはつながりません。動きを確かめるときは、`pnpm run build` で書き出してから Orchestrator で開いてください（[`orchestrator/README.md`](../orchestrator/README.md)）。
