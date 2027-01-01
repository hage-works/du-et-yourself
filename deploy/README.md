# 配置定義

Orchestrator の Pod 2 つと Redis 1 つを、名前空間 `du-et-yourself` に置く kustomize の定義です。

| 場所 | 中身 |
| --- | --- |
| [`base/`](base/) | どのクラスタでも同じ部分。自分のリポジトリから、コミットを固定して参照する |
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

## 決めていること

- 通信は NetworkPolicy で絞る。Redis には Orchestrator だけがつながる。Orchestrator から出られるのは、Redis、DNS、インターネットの 443 番だけで、家の中の機器には届かない。NetworkPolicy に対応したネットワークプラグイン（Calico など）が要る。
- 画面と API は、ログインした人にだけ返す。ログインなしで答えるのは、ログインの画面（`/auth/`）と、Kubernetes が生存確認に使う `/healthz` だけ。
- Redis の記録は PersistentVolume に置く。複製はないので、Redis のあるノードが止まると、戻るまで全体が止まる。
- タイムゾーンは、ConfigMap `time-zone` の `TZ` だけで決まる。初期値は `UTC`。全コンテナが同じ値を使い、変えると Orchestrator と Redis の Pod が入れ替わる。
- `config.yaml` を変えると ConfigMap の名前が変わり、Orchestrator の Pod が入れ替わる。答えている途中の Pod は、最長 5 分待ってから止まる。
