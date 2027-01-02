# Slack

Slack の Bot から、利用者ごとに DM で知らせるプラグインです。スマホには、Slack のアプリの通知として届きます。

```yaml
notices:
  url: http://192.0.2.20
  through:
    - plugin: slack
      to:
        alice: U0123456789
```

`to` には、`auth` の利用者の id ごとに、Slack のメンバー ID（プロフィールの「…」の「メンバー ID をコピー」）を書きます。1 つだけ書くと（`to: C0123456789`）、全員の分をそこへ送ります。チャンネルへ送るときは、Bot をそのチャンネルに招きます。

## 用意するもの

1. [`manifest.yaml`](manifest.yaml) から Slack のアプリを作り、ワークスペースに入れる（https://api.slack.com/apps の「Create New App」の「From a manifest」）。
2. 「OAuth & Permissions」の Bot User OAuth Token（`xoxb-` で始まる）を、環境変数 `SLACK_BOT_TOKEN` に入れる。

## 外へ出るもの

会話の題名、待っているわけ、画面の URL が Slack に残ります。答えの中身、許可する内容、失敗のわけは送りません（[`orchestrator/README.md`](../../orchestrator/README.md) の「知らせ」）。

権限は `chat:write` だけです。トークンが漏れると、この Bot の名前で、ワークスペースの人への DM と、Bot を招いたチャンネルへの投稿ができます。会話とファイルは読めません。

## 届かないとき

画面の左下に、Slack が返したわけが出ます。

| わけ | 直し方 |
| --- | --- |
| `invalid_auth`、`token_revoked`、`account_inactive` | トークンが違うか、無効になった。作り直して入れ替える |
| `channel_not_found` | `to` の ID が違うか、別のワークスペースの人 |
| `not_in_channel` | Bot をそのチャンネルに招く |
| `messages_tab_disabled` | アプリの「App Home」で Messages Tab を有効にする |

Slack のパソコン版を使っている間は、スマホの通知が遅れます。すぐに受け取るには、Slack の設定の「通知」で、モバイルへの通知のタイミングを、すぐに送るものに変えます（[Slack の説明](https://slack.com/help/articles/201355156-Configure-your-Slack-notifications)）。

## ライブラリを使わない理由

呼ぶ API は `chat.postMessage` の 1 つです。公式の SDK の再試行は、送れなかった知らせを Redis に残して送り直す中心の仕組みと重なるので、標準の `fetch` で呼びます。
