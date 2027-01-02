# 配置定義

Orchestrator の Pod 2 つと Redis 1 つを、名前空間 `du-et-yourself` に置く kustomize の定義です。

| 場所 | 中身 |
| --- | --- |
| [`base/`](base/) | どのクラスタでも同じ部分。自分のリポジトリから、コミットを固定して参照する |
| [`workspace/`](workspace/) | 全部の会話が同じ 1 台を使う作業環境を、Bot に持たせるときに足す部品 |
| [`sandbox/`](sandbox/) | 会話ごとに Pod を借りる作業環境を、Bot に持たせるときに足す部品 |
| [`relay/`](relay/) | 上の 2 つが使う、外へ出る口（中継） |
| [`example/`](example/) | 使う側の見本。`config.yaml`、イメージの版、StorageClass を決める |

イメージは [`Dockerfile`](../Dockerfile) から作ります。main に入るたびに、GitHub Actions が `ghcr.io/hage-works/du-et-yourself:<コミットの SHA>` として公開します（amd64 だけ）。[`test-image.sh`](test-image.sh) は、`base/` と同じ制限でイメージを動かし、起動、画面の配信、Claude Code の実行、停止を確かめます。

## 置き方

1. `example/` を自分のリポジトリに写し、`REPLACE` と書いた所を直す。イメージの版と `base/` の版は、同じコミットの SHA にする。`kustomization.yaml` の `TZ` でタイムゾーンを、`config.yaml` で Bot、モデル、本体を選ぶ。
2. 秘密の値を Secret `orchestrator` にする。中身は [`orchestrator/README.md`](../orchestrator/README.md) の「環境変数」で「秘密」と書いたもの。Sealed Secrets を使うなら、次のように暗号化したファイルだけを Git に置く。

   `sheets` の鍵の JSON は、改行を消して 1 行で `orchestrator.env` に入れる。

   ```sh
   echo "GOOGLE_SERVICE_ACCOUNT_KEY=$(tr -d '\n' < key.json)" >> orchestrator.env
   kubectl create secret generic orchestrator --namespace du-et-yourself \
     --from-env-file=orchestrator.env --dry-run=client --output yaml \
     | kubeseal --format yaml > orchestrator-sealedsecret.yaml
   ```

3. Argo CD などで適用する。
4. 手元から開き、`config.yaml` の `auth.users` に書いた利用者でログインする。Orchestrator は、`ALLOWED_HOSTS`（初期値は `localhost:8080`）にない名前で開かれると断る。

   ```sh
   kubectl port-forward --namespace du-et-yourself service/orchestrator 8080
   ```

5. port-forward なしで、家の LAN の端末から開けるようにするなら、[`example/lan.yaml`](example/lan.yaml) と、`kustomization.yaml` の `ALLOWED_HOSTS` を有効にする。クラスタの外から届く IP を持つ Service と、LAN からの接続だけを許す NetworkPolicy が増える。IP を割り当てる仕組み（MetalLB など）が要る。

   HTTPS ではないので、LAN の中で通信を盗み見られると、パスワードと会話が漏れうる。ほかで使っていないパスワードにし、インターネットには出さない。

## 作業環境を持たせる

Bot がコマンドを動かし、リポジトリを直せるようにするときだけ要ります。

```
画面 → Orchestrator ─ SSH → 作業環境 → 中継 → GitHub、決めた名前の HTTPS
            └─ GitHub の API（読むこと、許可された PR を作ること）→ GitHub
```

作業環境では、モデルが書いたコマンドがそのまま動きます。だまされても困らないように、鍵を 1 つも置かず、出口を中継だけにします。

置き方は 2 つあります。Kubernetes に [agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) を入れられるなら、並行する作業がぶつからない「会話ごとに Pod を借りる」を選びます。

### 1 台を全部の会話で使う

1. 作業環境の Pod を、名前空間 `du-et-yourself` に置く。ラベル `app.kubernetes.io/name: workspace` を付け、sshd を 2222 番で待たせ、同じ名前の Service を作る。中に要るのは bash、coreutils、git と、仕事で使う道具。Kubernetes のトークン、GitHub の鍵、モデルの鍵は置かない。
2. SSH の鍵を 1 組作り、公開鍵を作業環境に、秘密鍵を Secret `orchestrator` の `WORKSPACE_SSH_KEY` に置く。
3. GitHub のトークンを、Secret `relay` と Secret `orchestrator` の `GITHUB_TOKEN` に置く。中継は取得と push に、Orchestrator は API に使う。
4. [`example-workspace/`](example-workspace/) を見本に、作業環境と中継を足す。通してよいリポジトリと宛先は `relay.yaml` に書く。`config.yaml` の `tools` も有効にする。

### 会話ごとに Pod を借りる

Orchestrator は、作業場の名前空間に置いたひな形の Pod を、会話ごとに 1 つ借りて、使い終わったら返します。Orchestrator に渡す権限は、借りることと返すことだけです。Pod を直接作ること、中でコマンドを動かすこと、Secret を読むこと、ひな形を変えることはできません。

1. agent-sandbox の v1.0.15 以降を入れる。コントローラーに `--extensions` を付け、作業場の名前空間を見張らせる。
2. 作業場のイメージを作る。見本は [`example-sandbox/image/`](example-sandbox/image/)。鍵は入れない。
3. SSH の鍵を 2 組作る。ホスト鍵と、Orchestrator の公開鍵は、作業場の名前空間の Secret `workspace-sshd`（`ssh_host_ed25519_key`、`authorized_keys`）に、Orchestrator の秘密鍵は Secret `orchestrator` の `WORKSPACE_SSH_KEY` に置く。
4. GitHub のトークンと `THREAD_PASS_SECRET` を、Secret `relay` と Secret `orchestrator` に置く。
5. [`example-sandbox/workspaces/`](example-sandbox/workspaces/) を見本に、名前空間、権限、通信の制限、上限、種類ごとのひな形を置く。
6. [`example-sandbox/orchestrator/`](example-sandbox/orchestrator/) を見本に、中継と、Kubernetes の API への通信を足す。`config.yaml` には `tools.yaml` の中身を書く。

CI は、この見本を使い捨ての Kubernetes にそのまま置いて、借りる、守られる、消えても戻る、上限で入れ替わる、を確かめます（[`orchestrator/cluster/run.sh`](../orchestrator/cluster/run.sh)）。

### 中継

中継は、`branchPrefix` で始まるブランチを作ることと進めることだけを通し、main への push、タグ、ブランチの削除は断る。それでも、GitHub の側で main を保護しておく。

非公開のリポジトリを使うときは、`scopes` で範囲を分け、非公開を読む範囲の `write` に公開のリポジトリを書かない。`config.yaml` でも、範囲ごとに `agent-sandbox` と `github` の道具を 1 組ずつ作り、別の Bot に持たせる。分けないと、だまされた Bot が、非公開の中身を公開のリポジトリのブランチへ push できる。

## 決めていること

- 通信は NetworkPolicy で絞る。Redis には Orchestrator だけがつながる。Orchestrator から出られるのは、Redis、DNS、インターネットの 443 番だけで、家の中の機器には届かない。NetworkPolicy に対応したネットワークプラグイン（Calico など）が要る。
- 画面と API は、ログインした人にだけ返す。ログインなしで答えるのは、ログインの画面（`/auth/`）と、Kubernetes が生存確認に使う `/healthz` だけ。
- Redis の記録は PersistentVolume に置く。複製はないので、Redis のあるノードが止まると、戻るまで全体が止まる。
- タイムゾーンは、ConfigMap `time-zone` の `TZ` だけで決まる。初期値は `UTC`。全コンテナが同じ値を使い、変えると Orchestrator と Redis の Pod が入れ替わる。
- `config.yaml` を変えると ConfigMap の名前が変わり、Orchestrator の Pod が入れ替わる。答えている途中の Pod は、最長 5 分待ってから止まる。
