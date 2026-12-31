import { getLogger } from "@logtape/logtape";
import type { BackingStore } from "@du-et-yourself/core/ports";
import { TABLE_NAMES, type StoredRecord } from "@du-et-yourself/core/records";
import type { GoogleClient } from "./google.ts";
import { fromRow, HEADER, isTable, toRow } from "./rows.ts";

const log = getLogger(["du-et-yourself", "plugin", "sheets"]);
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";

/** 読み戻すとき、1 回に読む行数。Google が 1 回の応答にかけられる時間（180 秒）に収める。 */
const ROWS_PER_READ = 2_000;

export type SheetsOptions = {
  google: GoogleClient;
  /** 書き込む先のファイル。作ること、共有、容量の管理は、このプラグインの外で行う。 */
  spreadsheetId: string;
  /** 行の署名に使う鍵。 */
  signingKey: string;
};

type Tab = { sheetId: number; rowCount: number };
type Tabs = Map<string, Tab>;
type SheetList = { sheets: { properties: { sheetId: number; title: string; gridProperties?: { rowCount?: number } } }[] };

/** 記録を、渡された 1 つの Google スプレッドシートに書き出す。テーブル 1 つがシート 1 枚。 */
export function sheets(options: SheetsOptions): BackingStore {
  const { google, spreadsheetId, signingKey } = options;
  const file = `${SHEETS}/${spreadsheetId}`;
  let opened: Tabs | undefined;
  /** 前回の結果が分からないとき true。同じ行を足さないように、送る前にシートを確かめる。 */
  let unsure = true;

  async function readTabs(): Promise<Tabs> {
    const { sheets } = await google.call<SheetList>("GET", `${file}?fields=sheets.properties(sheetId,title,gridProperties.rowCount)`);
    return new Map(sheets.map(({ properties: { title, sheetId, gridProperties } }) => [title, { sheetId, rowCount: gridProperties?.rowCount ?? 0 }]));
  }

  /** ファイルを開く。空のファイルを渡されてもよいように、足りないシートを足す。 */
  async function openTabs(): Promise<Tabs> {
    if (opened) return opened;
    let tabs = await readTabs();
    const missing = TABLE_NAMES.filter((name) => !tabs.has(name));
    if (missing.length > 0) {
      const firstId = Math.max(0, ...[...tabs.values()].map((tab) => tab.sheetId)) + 1;
      await google.call("POST", `${file}:batchUpdate`, {
        requests: missing.flatMap((title, index) => [
          { addSheet: { properties: { sheetId: firstId + index, title, gridProperties: { frozenRowCount: 1, columnCount: HEADER.length } } } },
          appendCells(firstId + index, [HEADER]),
        ]),
      });
      tabs = await readTabs();
    }
    opened = tabs;
    return tabs;
  }

  async function readRows(range: string): Promise<string[][]> {
    const { values } = await google.call<{ values?: string[][] }>(
      "GET", `${file}/values/${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`,
    );
    return values ?? [];
  }

  async function alreadyWritten(records: StoredRecord[]): Promise<Set<string>> {
    const written = new Set<string>();
    for (const table of new Set(records.map((record) => record.table))) {
      for (const [id, version] of await readRows(`${table}!C2:D`)) written.add(`${table}:${id}:${version}`);
    }
    return written;
  }

  async function write(records: StoredRecord[]): Promise<void> {
    const tabs = await openTabs();
    const written = unsure ? await alreadyWritten(records) : new Set<string>();
    const fresh = records.filter((record) => !written.has(`${record.table}:${record.id}:${record.version}`));
    if (fresh.length === 0) return;
    // 1 回の batchUpdate は、すべて書けるか、何も書けないかのどちらかになる。
    await google.call("POST", `${file}:batchUpdate`, {
      requests: [...Map.groupBy(fresh, (record) => record.table)].map(([table, rows]) => {
        const tab = tabs.get(table);
        if (!tab) throw new Error(`シート ${table} がありません`);
        return appendCells(tab.sheetId, rows.map((record) => toRow(record, signingKey)));
      }),
    });
  }

  return {
    name: "sheets",
    // Google の上限は、1 人につき 1 分 60 回の書き込み。確かめる呼び出しの分を空けておく。
    limits: { maxBatch: 500, maxCallsPerMinute: 20 },

    async append(records) {
      try {
        await write(records);
        unsure = false;
      } catch (error) {
        unsure = true;
        // シートを人が消した場合に備えて、開き直す。
        opened = undefined;
        throw error;
      }
    },

    async *load() {
      const latest = new Map<string, StoredRecord>();
      let altered = 0;
      for (const [table, { rowCount }] of await readTabs()) {
        if (!isTable(table)) continue;
        for (let first = 2; first <= rowCount; first += ROWS_PER_READ) {
          const last = Math.min(first + ROWS_PER_READ - 1, rowCount);
          for (const row of await readRows(`${table}!A${first}:ZZ${last}`)) {
            if (row.length === 0) continue;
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

