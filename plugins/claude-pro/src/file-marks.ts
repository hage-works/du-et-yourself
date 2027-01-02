import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import type { ModelFile } from "@du-et-yourself/core/ports";

const MARK = "dey-file:";

/**
 * セッションの記録に、見せたファイルの中身を残さない。代わりに、どのファイルかの印を書き、読み戻すときに中身を入れ直す。
 * 会話に付いたファイルを消せば、続きの会話からも消える。どこにも置いていないもの（作業環境のファイル）は、続きの会話には残らない。
 */
export class FileMarks implements SessionStore {
  private readonly store: SessionStore;
  private readonly file: (id: string) => Promise<ModelFile | null>;
  /** 中身（base64）から、ファイルの ID を引く。 */
  private readonly known = new Map<string, string>();

  constructor(store: SessionStore, file: (id: string) => Promise<ModelFile | null>) {
    this.store = store;
    this.file = file;
  }

  /** これから見せるもの。 */
  know(files: readonly ModelFile[]): void {
    for (const { id, data } of files) this.known.set(data, id);
  }

  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    await this.store.append(key, this.known.size === 0 ? entries : entries.map((entry) => this.mark(entry)));
  }

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    const entries = await this.store.load(key);
    return entries && Promise.all(entries.map(async (entry) => (await this.restore(entry)) as SessionStoreEntry));
  }

  /** 中身は、記録の中の決まった場所だけに書かれるとは限らないので、どこにあっても置き換える。 */
  private mark(entry: SessionStoreEntry): SessionStoreEntry {
    const before = JSON.stringify(entry);
    let after = before;
    for (const [data, id] of this.known) after = after.replaceAll(data, `${MARK}${id}`);
    return after === before ? entry : (JSON.parse(after) as SessionStoreEntry);
  }

  /** 発言の文に同じ印が書いてあっても、そこには入れない。 */
  private async restore(value: unknown): Promise<unknown> {
    if (Array.isArray(value)) return Promise.all(value.map((item) => this.restore(item)));
    if (typeof value !== "object" || value === null) return value;
    const { type, source } = value as { type?: unknown; source?: { data?: unknown } };
    if ((type === "image" || type === "document") && typeof source?.data === "string" && source.data.startsWith(MARK)) {
      const file = await this.file(source.data.slice(MARK.length));
      if (!file) return { type: "text", text: "（ここで見せたファイルは、もうありません。作業環境のファイルなら、読み直せば見られます）" };
      this.know([file]);
      return { ...value, source: { ...source, data: file.data } };
    }
    return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await this.restore(item)] as const)));
  }
}
