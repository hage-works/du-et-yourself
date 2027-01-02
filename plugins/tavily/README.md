# Tavily

[Tavily の API](https://docs.tavily.com/documentation/api-reference/endpoint/search) で Web を検索し、ページを読む道具のプラグインです。家の LLM のように、Web の道具を備えていないモデルのために使います。

`web` を備えたモデル（Claude など）が答えるときは、この道具を渡しません。1 つの Bot に両方を書いておけば、答えるモデルに合わせて切り替わります。

```yaml
tools:
  search:
    plugin: tavily
bots:
  - id: secretary
    tools: [web, search]
```

鍵は環境変数 `TAVILY_API_KEY` に入れます。

## 外へ出るもの

検索の言葉と、読むページの URL が Tavily に送られます。Tavily の設定の「Allow use of query data」を切ると、[残されず、改善にも使われません](https://help.tavily.com/articles/4205958832-understanding-the-allow-use-of-query-data-setting)。

読めるのは、利用者が書いた URL と、検索の結果か読んだページに出てきた URL だけです。悪意のあるページが、会話の中身を付けた URL を Bot に開かせて、外へ送るのを防ぐためです。検索の言葉に会話の中身を入れることまでは防げないので、外へ出したくないものを読める Bot には、Web の道具を持たせません。

## 枠

無料の枠は[月に 1,000 回](https://docs.tavily.com/documentation/api-credits)で、支払いの登録は要りません。検索は 1 回、ページを読むのは 5 ページで 1 回と数えます。使い切ると、検索できないことがモデルに伝わり、料金はかかりません。
