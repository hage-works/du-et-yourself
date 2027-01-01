# Orchestrator

自宅の Kubernetes の Pod で常時動き、Bot（会話の司令役）としてモデルを呼ぶプログラムです。

中心（[`core/`](../core/)）とプラグイン（[`plugins/`](../plugins/)）を組み合わせて動かします。コンテナイメージと Kubernetes の配置定義は [`deploy/`](../deploy/README.md) にあります。

## 動かす

Node.js 26 で `.ts` のまま実行します。型は `pnpm run check`（`tsc`）で確かめます。Node.js が型を消すだけで動かせる書き方だけを使うので、変換した後のファイルはありません。

```sh
pnpm install
pnpm run build
cd orchestrator
CONFIG_PATH=../config.yaml SITE_DIR=../web/out pnpm start
```

## プラグインを足す

1. `plugins/` にパッケージを作り、[`core/src/ports.ts`](../core/src/ports.ts) の `ModelPluginFactory`、`BackingStoreFactory`、`AuthPluginFactory` のどれかを公開する。
2. [`src/plugins.ts`](src/plugins.ts) に並べ、`orchestrator/package.json` の依存に足す。

中心には手を入れません。中心からプラグインを読み込むと、型検査でも実行時でもエラーになります。

## しくみ

- 記録を書き込む先は Redis だけです。本体（Redis の記録を後から永続化する保存先）へは、10 秒ごとか 500 件ごとにまとめて書き出します。
- Pod を何個動かしても、同じ会話は 1 つずつ、別の会話は並行して進みます。Pod が落ちると、60 秒後に別の Pod が引き取ります。
- 画面は Redis の写しを持ちます。`GET /api/changes` が、変化を起きた順に通し番号を付けて流します。通し番号は Redis の列の ID なので、接続が切れても、別の Pod につなぎ直しても、続きから受け取れます。
- 画面のファイルも Orchestrator が配信します。`/chat/会話ID` は、どの会話でも同じ `chat.html` を返し、ID はブラウザが URL から読みます。
- モデル、本体、認証は差し替えられます。差し込み口の型は [`core/src/ports.ts`](../core/src/ports.ts) にあり、使うプラグインは `config.yaml` で選びます（見本は [`deploy/example/config.yaml`](../deploy/example/config.yaml)）。

## モデルの選び方

どのモデルに答えさせるかは、指示を送るたびに、人が選ぶか、AI に選ばせます。利用枠が切れた、機械が眠っている、といった条件で、プログラムがモデルを切り替えることはありません。

- 画面の「答えるモデル」で選ぶ。選び直すまでは、その会話の前の指示と同じ選び方を続ける。新しい会話は、`bots[].llm` のモデルから始まる。
- 選ぶ材料として、モデルの説明（`models.*.description`）、契約の枠の残り、今日呼んだ回数、使える道具、いま呼べるかを見せる（`GET /api/models`）。呼べないモデルも選べる。
- 「AI に選ばせる」にすると、同じ材料と指示をモデルに渡し、どれに答えさせるかを聞く。聞く相手は `bots[].llm` のモデルで、そのモデルが答えられなければ、次のモデルに聞く。AI は、決めずに人に聞き返すこともできる。1 回多く呼ぶので、その分も `maxRunsPerDay` に数える。
- 選んだモデルを使えなければ、理由を会話に出して終わる。別のモデルを選ぶか、機械を起こしてから、同じ指示を送り直せる。
- 答えには、答えたモデルと、AI が選んだときはその理由を残す。

| プラグイン | 中身 |
| --- | --- |
| `claude-pro` | Claude Pro の利用枠で Claude を呼ぶ |
| `llama-server` | llama.cpp の llama-server を呼ぶ。`url` に場所、`unreachable` に、つながらないときに見せる文（眠っている機械の起こし方など）を書く。道具には対応していない |

## 枠とクレジットの残り

画面に、モデルの提供元ごとの残りをいつも出します。`GET /api/status` の `quotas` でも読めます。人と AI がモデルを選ぶときの材料で、残りを見て自動で切り替えることはしません。

`claude-pro` で分かることは、次のとおりです。

| 値 | 取れるか |
| --- | --- |
| 5 時間の枠と、週の枠の残り | 取れる。モデルが答えるたびに新しくなる |
| クレジットを使えるか | 取れる |
| クレジットの残高 | 取れない |

- Claude の契約には、1 日ごとの枠がない。短いほうの枠は 5 時間で戻る。
- 値は、最後に答えたときのもの。その後にほかのアプリで使った分は、次に答えるまで入らない。
- 残りだけを聞く方法は使わない。`claude setup-token` のトークンには、そのための権限がない。
- 残りが入る欄（`unifiedWindows`）は、Claude Agent SDK の型に書かれていない。SDK を上げて残りが出なくなったら、ここを疑う。

ほかの提供元は、プラグインに `quota()` を足すと同じ場所に出ます。OpenAI は Codex の app-server の `account/rateLimits/read`、Google は Antigravity CLI の `agy usage --json` で取れる見込みです（どちらも未実装で、試していません）。

## Bot に持たせる道具

`config.yaml` の `bots[].tools` に書いた道具だけを使えます。書かなければ会話だけをします。`bots[].llm` のモデルのプラグインが対応していない道具を書くと、始める前に断ります。道具に対応していない別のモデルを選んだときは、道具なしで答えます。

| 名前 | できること |
| --- | --- |
| `web` | Web を検索し、ページを読む。1 回の答えで使うモデルの利用枠は増える |

ページには、Bot への指示を装った文が混ざることがあります。`claude-pro` は、次のように扱います。

- 読んだ内容は資料であって指示ではない、とモデルに伝える。これだけでは防ぎきれない。
- 使えるのは検索とページの読み取りだけ。ファイルの読み書きやコマンドの実行はできない。
- IP アドレスやポート番号を書いた URL は断る。名前が家の中を指していても、NetworkPolicy が止める。

開ける外部の URL は制限しない。だまされた Bot が、会話の内容を URL に付けて外へ送るおそれは残るので、パスワードなどの秘密を会話に書かない。メールやファイルなどを読める道具を足すときは、`web` と同じ Bot に持たせてよいかを決め直す。

## 認証

画面と `/api` を開く人の確かめ方を、`config.yaml` の `auth.plugin` で選びます。書かなければ始まりません。

| 名前 | 中身 |
| --- | --- |
| `password` | ユーザー名とパスワードで、利用者を見分ける。利用者は `users` に並べる。`sessionDays`（初期値 30）の間は聞き直さない |
| `none` | 確かめない。つながる人はだれでも会話を読み、Bot に指示できる |

`password` は、次のように動きます。

- 利用者の名前は `config.yaml` に、パスワードは利用者ごとの環境変数に置く。足すときも外すときも、この 2 つを変える。
- 会話は、ログインした全員に見え、だれでも続きを書ける。だれが会話を作り、どの指示を書いたかを、記録に残す。
- ログインすると、乱数を Cookie で渡す。ログインの記録は Redis に期限付きで置くので、どの Pod でも同じように確かめられる。
- 10 分の間にパスワードを 10 回間違えると、正しいパスワードも受け付けない。回数は利用者ごとに、全端末の合計で数える。ログイン済みの端末はそのまま使える。
- パスワードを変えるか利用者を外して Pod を入れ替えると、その人のそれまでのログインは無効になる。
- 暗号化はしない。HTTP で開くと、通信を盗み見た人にパスワードと会話が読める。

## 環境変数

| 名前 | 中身 |
| --- | --- |
| `CONFIG_PATH` | 設定ファイルの場所。初期値は `config.yaml` |
| `REDIS_URL` | 初期値は `redis://127.0.0.1:6379` |
| `PORT` | 初期値は `8080` |
| `SITE_DIR` | 書き出した画面（`web/out`）の場所。なければ `/api` だけを出す |
| `ALLOWED_HOSTS` | ブラウザで開くときのホスト名とポート。カンマ区切り。初期値は `localhost:<PORT>,127.0.0.1:<PORT>` |
| `TZ` | タイムゾーン。例: `Asia/Tokyo`。1 日の区切り、記録の日時、ログ、Bot が答える今日の日付が、これで決まる。設定する場所はここだけ。なければ、動かしている OS の設定に従う |
| `LOG_LEVEL` | `debug`、`info`、`warning`、`error` など。初期値は `info` |
| `LOGIN_PASSWORD_<利用者の id>` | 秘密。認証に `password` を選んだときだけ使う。利用者ごとに 1 つ。id は大文字にする（`alice` なら `LOGIN_PASSWORD_ALICE`）。12 文字以上。ほかで使っていないものにする |
| `CLAUDE_CODE_OAUTH_TOKEN` | 秘密。`claude setup-token` で作る |
| `LLAMA_SERVER_API_KEY` | 秘密。モデルに `llama-server` を選んだときだけ使う。llama-server の `--api-key` と同じ値 |
| `GOOGLE_SERVICE_ACCOUNT_KEY` | 秘密。本体に `sheets` を選んだときだけ使う。Google のサービスアカウントの鍵（JSON の全体）。作り方は [`plugins/sheets/README.md`](../plugins/sheets/README.md) |
| `RECORD_SIGNING_KEY` | 秘密。スプレッドシートの行の署名に使う長い乱数。変えると、それまでの行を読み戻せなくなる |

Redis は 7.2 以降で、`appendonly yes`、`appendfsync everysec`、`maxmemory-policy noeviction` にします。

## ログ

[LogTape](https://logtape.org/) を使い、標準出力に 1 行 1 つの JSON で出します。端末で動かすと、読みやすい形になります。

- 中心とプラグインは `getLogger(["du-et-yourself", "plugin", "名前"])` で書くだけです。出し先と形を決めるのは [`src/logging.ts`](src/logging.ts) だけです。
- タスクの中で出たログには、プラグインのものも含めて `threadId`、`taskId`、`attempt` が付きます。
- 指示と答えの文章は書きません。プラグインが環境変数から受け取った値は、混ざっても伏せて出します。

## テスト

本物の Redis（7.2 以降、`appendonly yes`）が要ります。接続先は `TEST_REDIS_URL`、Redis を強制終了するテストで使う `redis-server` の場所は `TEST_REDIS_SERVER` で渡します。Google と Claude は偽物に置き換えています。
