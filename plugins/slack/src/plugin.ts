import type { NotifierPlugin, Notice } from "@du-et-yourself/core/ports";

export type SlackOptions = {
  /** Bot のトークン。要る権限は chat:write だけ。 */
  token: string;
  /** 利用者ごとの届け先。1 つだけ書けば、全員の分をそこへ送る。 */
  to: string | ReadonlyMap<string, string>;
  /** テストで差し替える。 */
  api?: string;
};

const TIMEOUT_MS = 10_000;

/** Slack の Bot から、利用者への知らせを送る。メンバー ID へ送ると、その人だけに見える DM になる。 */
export function slack({ token, to, api = "https://slack.com/api" }: SlackOptions): NotifierPlugin {
  return {
    name: "slack",
    async send(userId, notices) {
      const channel = typeof to === "string" ? to : to.get(userId);
      if (channel === undefined) return false;
      const response = await fetch(`${api}/chat.postMessage`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
        // リンクの先は家の中なので、Slack に中身を見に行かせない。
        body: JSON.stringify({ channel, text: notices.map(line).join("\n"), unfurl_links: false, unfurl_media: false }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`Slack が ${response.status} を返しました`);
      // 断ったときも 200 で、わけは error に入る。
      const { ok, error } = (await response.json()) as { ok: boolean; error?: string };
      if (!ok) throw new Error(`Slack が投稿を断りました: ${error}`);
      return true;
    },
  };
}

const line = ({ text, url }: Notice) => `${escape(text)} <${escape(url)}|開く>`;

/** 題名に書かれた文字が、メンションやリンクとして働かないようにする。 */
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
