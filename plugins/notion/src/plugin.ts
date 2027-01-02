import { array, enum as choice, int, object, string } from "zod";
import { defineTool, type ToolPlugin } from "@du-et-yourself/core/ports";
import { client, idOf, orRefusal } from "./client.ts";
import { describeSchema, textOf, titleOf, toProperties, type Schema } from "./properties.ts";

export type NotionOptions = {
  token: string;
  /** 新しいページを作るデータソース。ほかの場所には作らない。 */
  dataSource: string;
  /** この Notion の使い方。列に何を書くかなど。 */
  guide?: string;
  /** テストで差し替える。 */
  api?: string;
};

/** 1 回に返すページの長さ。モデルに渡せる長さより短くして、途中を省かれないようにする。 */
const PAGE_CHARS = 10_000;
const MAX_FOUND = 20;
const MAX_ROWS = 50;

const BAD_ID = "page に、ページの ID か URL をそのまま書いてください。";

/**
 * Notion の API。見えるのは、Notion の側で、この接続に見せたページだけ。
 * ページを消すことと、子のページを消す書き換えはできない。本文の書き換えは、Notion の履歴から戻せる。
 */
export function notion({ token, dataSource, guide, api = "https://api.notion.com" }: NotionOptions): ToolPlugin {
  const call = client(token, api);
  const page = string().describe("ページの ID か URL");
  const properties = array(object({ name: string().describe("列の名前"), values: array(string()).describe("値。multi_select だけは、いくつでも書ける。checkbox は true か false") }));
  const schemaOf = async (id: string, signal: AbortSignal): Promise<Schema> => (await call("GET", `data_sources/${id}`, signal)).properties;

  return {
    name: "notion",
    guide: `Notion（notion_ で始まる道具）:
- 書き足すときも直すときも、先に同じ題のページがないかを確かめ、あれば新しく作らずに、そのページを直す。
- 本文は Markdown で書く。秘密の値は書かない。
- 作るか直すかしたら、ページの URL を答えに書く。${guide ? `\n${guide}` : ""}`,
    tools: [
      defineTool({
        name: "notion_search",
        description: "Notion のページとデータソースを、題名に入っている言葉で探す。本文の中は探せない。",
        input: object({ query: string().min(1).describe("題名に入っていそうな短い言葉") }),
        approval: "run",
        run: ({ query }, { signal }) => orRefusal(async () => {
          const { results } = await call("POST", "search", signal, { query, page_size: MAX_FOUND });
          if (results.length === 0) return { ok: true, text: "見つかりませんでした。題名に入っていそうな、別の短い言葉で探してください。" };
          return { ok: true, text: results.map((item: any) => `- ${titleOf(item)}${item.object === "data_source" ? "（データソース）" : ""} ${item.last_edited_time?.slice(0, 10) ?? ""}\n  ${item.object === "data_source" ? item.id : item.url}`).join("\n") };
        }),
      }),
      defineTool({
        name: "notion_list",
        description: "データソース（表）の行を、新しく直された順に並べる。",
        input: object({
          dataSource: string().optional().describe("データソースの ID。書かなければ、新しいページを作る先のデータソース"),
          limit: int().min(1).max(MAX_ROWS).optional().describe("行の数。書かなければ 20"),
        }),
        approval: "run",
        run: ({ dataSource: given, limit = 20 }, { signal }) => orRefusal(async () => {
          const id = given === undefined ? dataSource : idOf(given);
          if (!id) return { ok: false, text: "dataSource に、データソースの ID をそのまま書いてください。" };
          const [schema, { results }] = await Promise.all([
            schemaOf(id, signal),
            call("POST", `data_sources/${id}/query`, signal, { page_size: limit, sorts: [{ timestamp: "last_edited_time", direction: "descending" }] }),
          ]);
          const rows = results.map((row: any) => `- ${titleOf(row)} ${row.last_edited_time.slice(0, 10)}${describeRow(row.properties)}\n  ${row.url}`);
          return { ok: true, text: `列:\n${describeSchema(schema)}\n\n行:\n${rows.join("\n") || "（なし）"}` };
        }),
      }),
      defineTool({
        name: "notion_read",
        description: "Notion のページを 1 つ読み、列の値と本文を Markdown で返す。長いページは分けて返す。",
        input: object({ page, from: int().min(0).optional().describe("続きを読むとき、前の結果に書いてあった数") }),
        approval: "run",
        run: ({ page, from = 0 }, { signal }) => orRefusal(async () => {
          const id = idOf(page);
          if (!id) return { ok: false, text: BAD_ID };
          const [info, body] = await Promise.all([call("GET", `pages/${id}`, signal), call("GET", `pages/${id}/markdown`, signal)]);
          const text: string = body.markdown;
          const end = from + PAGE_CHARS;
          return {
            ok: true,
            text: `${from === 0 ? `# ${titleOf(info)}\n${info.url}${describeRow(info.properties)}\n\n` : ""}${text.slice(from, end)}`
              + (end < text.length ? `\n\n（本文は全部で ${text.length} 文字。続きは from に ${end} を渡す）` : body.truncated ? "\n\n（長すぎて、この後ろは読めない）" : ""),
          };
        }),
      }),
      defineTool({
        name: "notion_create",
        description: "Notion に新しいページを作る。",
        input: object({
          title: string().min(1),
          properties: properties.optional().describe("列の値。列の名前と選べる値が分からなければ、notion_list で見る"),
          markdown: string().describe("本文。題名は書かない"),
        }),
        approval: "ask",
        summary: ({ title }) => `Notion にページ「${title}」を作る`,
        run: ({ title, properties = [], markdown }, { signal }) => orRefusal(async () => {
          const schema = await schemaOf(dataSource, signal);
          const values = toProperties(properties, schema);
          if (typeof values === "string") return { ok: false, text: values };
          const name = Object.entries(schema).find(([, { type }]) => type === "title")![0];
          const created = await call("POST", "pages", signal, {
            parent: { type: "data_source_id", data_source_id: dataSource },
            properties: { ...values, [name]: { title: [{ text: { content: title } }] } },
            markdown,
          });
          return { ok: true, text: `作りました: ${created.url}` };
        }),
      }),
      defineTool({
        name: "notion_edit",
        description: "Notion のページの本文を、書き換えるか、終わりに書き足す。先に notion_read で読む。",
        input: object({
          page,
          mode: choice(["replace", "append"]).describe("replace は old を new に書き換える。append は new を本文の終わりに足す"),
          old: string().optional().describe("replace のとき、書き換える前の文。notion_read が返した本文から 1 文字も変えずに写し、1 か所だけに当たる長さにする"),
          new: string().describe("書き換えた後の文か、足す文。Markdown"),
        }),
        approval: "ask",
        summary: ({ page, mode, new: text }) => `Notion のページ ${page} ${mode === "append" ? "の終わりに書き足す" : "を書き換える"}: ${text.slice(0, 80)}`,
        refuse: ({ page, mode, old }) => (idOf(page) === null ? BAD_ID : mode === "replace" && !old ? "replace のときは、old に書き換える前の文を書いてください。" : null),
        run: ({ page, mode, old, new: text }, { signal }) => orRefusal(async () => {
          const id = idOf(page);
          if (!id) return { ok: false, text: BAD_ID };
          if (mode === "replace" && !old) return { ok: false, text: "replace のときは、old に書き換える前の文を書いてください。" };
          await call("PATCH", `pages/${id}/markdown`, signal, mode === "append"
            ? { type: "insert_content", insert_content: { content: text, position: { type: "end" } } }
            : { type: "update_content", update_content: { content_updates: [{ old_str: old, new_str: text }] } });
          return { ok: true, text: "直しました。" };
        }),
      }),
      defineTool({
        name: "notion_set",
        description: "Notion のページの列の値を変える。",
        input: object({ page, properties: properties.min(1) }),
        approval: "ask",
        summary: ({ page, properties }) => `Notion のページ ${page} の ${properties.map(({ name, values }) => `${name} を ${values.join("、") || "空"}`).join("、")} にする`,
        refuse: ({ page }) => (idOf(page) === null ? BAD_ID : null),
        run: ({ page, properties }, { signal }) => orRefusal(async () => {
          const id = idOf(page);
          if (!id) return { ok: false, text: BAD_ID };
          const { parent } = await call("GET", `pages/${id}`, signal);
          if (!parent.data_source_id) return { ok: false, text: "このページは、データソースの行ではないので、列がありません。" };
          const values = toProperties(properties, await schemaOf(parent.data_source_id, signal));
          if (typeof values === "string") return { ok: false, text: values };
          await call("PATCH", `pages/${id}`, signal, { properties: values });
          return { ok: true, text: "変えました。" };
        }),
      }),
    ],
  };
}

function describeRow(properties: Record<string, any>): string {
  const values = Object.entries(properties).filter(([, { type }]) => type !== "title").flatMap(([name, property]) => {
    const text = textOf(property);
    return text === null ? [] : [`${name}=${text}`];
  });
  return values.length === 0 ? "" : ` [${values.join("、")}]`;
}
