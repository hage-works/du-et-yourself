# Notion

Notion のページを探して読み、新しいページを作り、前からあるページを直す道具のプラグインです。[Notion の API](https://developers.notion.com/guides/data-apis/working-with-markdown-content) を直接呼びます。

## できることと、できないこと

| 道具 | すること | 設定に書かないときの扱い |
| --- | --- | --- |
| `notion_search` | 題名の言葉で探す。本文の中は探せない（API にない） | 尋ねずに動かす |
| `notion_list` | データソースの列と、新しく直された行を並べる | 尋ねずに動かす |
| `notion_read` | 1 つのページの、列の値と本文を読む | 尋ねずに動かす |
| `notion_create` | 決めたデータソースに、ページを作る | 許可を待つ |
| `notion_edit` | 本文の 1 か所を書き換えるか、終わりに書き足す | 許可を待つ |
| `notion_set` | 列の値を変える。選択肢は増やさない | 許可を待つ |

ページを消すことと、ほかの場所に新しいページを作ることはできません。見えるのは、Notion の側でこの接続に見せたページと、その下のページだけです。

## 用意するもの

1. Notion の設定で、内部の接続（internal connection）を作る。読む・足す・直す、の 3 つを許す。人の情報は要らない。
2. 使わせたいデータベースを開き、作った接続を足す。
3. 接続のトークンを環境変数 `NOTION_TOKEN` に入れる。
4. `config.yaml` に、新しいページを作るデータソースの ID を書く。

   ```yaml
   tools:
     notion:
       plugin: notion
       dataSource: ...
       # 列に何を書くかなど。モデルへの指示に足す
       guide: 作業の記録は、種類を「構築ログ」にする。
       # off にした道具は渡さない
       approval: { notion_create: run, notion_edit: ask }
   ```

Notion に外へ出したくないことを書いているなら、Web を使える Bot には、`notion_search`・`notion_list`・`notion_read` を `off` にして持たせます。悪意のあるページを読んだ Bot が、Notion の中身を検索の言葉に付けて外へ送るのを防ぐためです。
