import { getLogger } from "@logtape/logtape";
import type { BackingStore } from "@du-et-yourself/core/ports";
import { TABLE_NAMES, type StoredRecord } from "@du-et-yourself/core/records";
import type { GoogleClient } from "./google.ts";
import { fromRow, HEADER, isTable, toRow } from "./rows.ts";

const log = getLogger(["du-et-yourself", "plugin", "sheets"]);
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const DRIVE = "https://www.googleapis.com/drive/v3/files";

export type SheetsOptions = {
  google: GoogleClient;
  /** ファイルの名前の先頭。後ろに年月が付く。 */
  titlePrefix: string;
  /** 行の署名に使う鍵。 */
  signingKey: string;
  /** 月の区切りに使うタイムゾーン。 */
  timeZone: string;
};

type Book = { id: string; sheets: Map<string, number> };
type SheetList = { sheets: { properties: { sheetId: number; title: string } }[] };

/** 記録を Google スプレッドシートに書き出す。1 か月に 1 ファイル、テーブル 1 つがシート 1 枚。 */
export function sheets(options: SheetsOptions): BackingStore {
  const { google, titlePrefix, signingKey, timeZone } = options;
  const books = new Map<string, Book>();
  /** 前回の結果が分からないとき true。同じ行を足さないように、送る前にシートを確かめる。 */
  let unsure = true;

  const monthOf = (at: number) =>
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit" }).format(at);

  async function listBooks(month?: string): Promise<{ id: string; month: string }[]> {
    const marker = { key: "deyStore", value: titlePrefix };
    const conditions = [marker, ...(month ? [{ key: "deyMonth", value: month }] : [])]
      .map(({ key, value }) => `appProperties has { key='${key}' and value='${value.replace(/[\\']/g, "\\$&")}' }`);
    const found: { id: string; month: string }[] = [];
    let pageToken = "";
    do {
      const search = new URLSearchParams({
        q: [...conditions, "trashed = false"].join(" and "),
        fields: "nextPageToken,files(id,appProperties)",
        orderBy: "createdTime",
        ...(pageToken && { pageToken }),
      });
      const page = await google.call<{ nextPageToken?: string; files: { id: string; appProperties: { deyMonth: string } }[] }>(
        "GET", `${DRIVE}?${search}`,
      );
      found.push(...page.files.map((file) => ({ id: file.id, month: file.appProperties.deyMonth })));
      pageToken = page.nextPageToken ?? "";
    } while (pageToken);
    return found;
  }

  async function readBook(id: string): Promise<Book> {
    const { sheets } = await google.call<SheetList>("GET", `${SHEETS}/${id}?fields=sheets.properties(sheetId,title)`);
    return { id, sheets: new Map(sheets.map(({ properties }) => [properties.title, properties.sheetId])) };
  }

  /** その月のファイルを開く。なければ作り、足りないシートも足す。 */
  async function openBook(month: string): Promise<Book> {
    const cached = books.get(month);
    if (cached) return cached;
    let id = (await listBooks(month))[0]?.id;
    if (!id) {
      const created = await google.call<{ id: string }>("POST", `${DRIVE}?fields=id`, {
        name: `${titlePrefix} ${month}`,
        mimeType: "application/vnd.google-apps.spreadsheet",
        appProperties: { deyStore: titlePrefix, deyMonth: month },
      });
      id = created.id;
    }
    let book = await readBook(id);
    const missing = TABLE_NAMES.filter((name) => !book.sheets.has(name));
    if (missing.length > 0) {
      const firstId = Math.max(0, ...book.sheets.values()) + 1;
      await google.call("POST", `${SHEETS}/${id}:batchUpdate`, {
        requests: missing.flatMap((title, index) => [
          { addSheet: { properties: { sheetId: firstId + index, title, gridProperties: { frozenRowCount: 1, columnCount: HEADER.length } } } },
          appendCells(firstId + index, [HEADER]),
        ]),
      });
      book = await readBook(id);
    }
    books.set(month, book);
    return book;
  }

  async function readRows(bookId: string, range: string): Promise<string[][]> {
    const { values } = await google.call<{ values?: string[][] }>(
      "GET", `${SHEETS}/${bookId}/values/${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`,
    );
    return values ?? [];
  }

  async function alreadyWritten(book: Book, records: StoredRecord[]): Promise<Set<string>> {
    const written = new Set<string>();
    for (const table of new Set(records.map((record) => record.table))) {
      for (const [id, version] of await readRows(book.id, `${table}!C2:D`)) written.add(`${table}:${id}:${version}`);
    }
    return written;
  }

  async function appendTo(month: string, records: StoredRecord[]): Promise<void> {
    const book = await openBook(month);
    const written = unsure ? await alreadyWritten(book, records) : new Set<string>();
    const fresh = records.filter((record) => !written.has(`${record.table}:${record.id}:${record.version}`));
    if (fresh.length === 0) return;
    const byTable = Map.groupBy(fresh, (record) => record.table);
    // 1 回の batchUpdate は、すべて書けるか、何も書けないかのどちらかになる。
    await google.call("POST", `${SHEETS}/${book.id}:batchUpdate`, {
      requests: [...byTable].map(([table, rows]) => {
        const sheetId = book.sheets.get(table);
        if (sheetId === undefined) throw new Error(`シート ${table} がありません`);
        return appendCells(sheetId, rows.map((record) => toRow(record, signingKey)));
      }),
    });
  }

  return {
    name: "sheets",
    // Google の上限は、1 人につき 1 分 60 回の書き込み。確かめる呼び出しの分を空けておく。
    limits: { maxBatch: 500, maxCallsPerMinute: 20 },

    async append(records) {
      try {
        for (const [month, rows] of Map.groupBy(records, (record) => monthOf(record.at))) await appendTo(month, rows);
        unsure = false;
      } catch (error) {
        unsure = true;
        // ファイルやシートを人が消した場合に備えて、開き直す。
        books.clear();
        throw error;
      }
    },

    async *load() {
      const latest = new Map<string, StoredRecord>();
      let altered = 0;
      for (const { id } of await listBooks()) {
        const book = await readBook(id);
        for (const table of book.sheets.keys()) {
          if (!isTable(table)) continue;
          for (const row of await readRows(id, `${table}!A2:ZZ`)) {
            const record = fromRow(table, row, signingKey);
            if (!record) {
              altered += 1;
              continue;
            }
            const key = `${table}:${record.id}`;
            if ((latest.get(key)?.version ?? 0) < record.version) latest.set(key, record);
          }
        }
      }
      if (altered > 0) log.warn("署名が合わない行は読み戻しませんでした", { rows: altered });
      yield* latest.values();
    },
  };
}

/** 文字列として書く。「=」で始まる文章が数式として動くことはない。 */
function appendCells(sheetId: number, rows: string[][]) {
  return {
    appendCells: {
      sheetId,
      rows: rows.map((row) => ({ values: row.map((stringValue) => ({ userEnteredValue: { stringValue } })) })),
      fields: "userEnteredValue",
    },
  };
}

