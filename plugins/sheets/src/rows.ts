import { createHmac, timingSafeEqual } from "node:crypto";
import { TABLE_NAMES, type StoredRecord, type TableName } from "@du-et-yourself/core/records";
import { localTime } from "@du-et-yourself/core/time";

/** 1 セルの上限は 50,000 文字。長い JSON は右の列へ続ける。 */
const CELL_CHARS = 40_000;

export const HEADER = ["日時", "内容", "ID", "版", "署名", "JSON"];
export const COLUMN = { at: 0, summary: 1, id: 2, version: 3, signature: 4, json: 5 } as const;

export function isTable(name: string): name is TableName {
  return (TABLE_NAMES as readonly string[]).includes(name);
}

export function toRow(record: StoredRecord, key: string): string[] {
  const row = [
    localTime(record.at), summaryOf(record), record.id, String(record.version), sign(record, key),
  ];
  for (let i = 0; i < record.json.length; i += CELL_CHARS) row.push(record.json.slice(i, i + CELL_CHARS));
  return row;
}

/** 署名が合わない行（人が書き換えた行）は null。 */
export function fromRow(table: TableName, row: string[], key: string): StoredRecord | null {
  const record: StoredRecord = {
    table,
    id: row[COLUMN.id] ?? "",
    version: Number(row[COLUMN.version]),
    at: Date.parse(row[COLUMN.at] ?? ""),
    json: row.slice(COLUMN.json).join(""),
  };
  const expected = Buffer.from(sign(record, key));
  const actual = Buffer.from(row[COLUMN.signature] ?? "");
  return expected.length === actual.length && timingSafeEqual(expected, actual) ? record : null;
}

function sign(record: StoredRecord, key: string): string {
  const content = JSON.stringify([record.table, record.id, record.version, record.at, record.json]);
  return createHmac("sha256", key).update(content).digest("base64url");
}

/** 人が表を開いたときに読む列。動作には使わない。 */
function summaryOf(record: StoredRecord): string {
  const data = JSON.parse(record.json) as Record<string, unknown>;
  const value = data.title ?? data.text ?? data.summary ?? data.tool ?? data.state ?? data.model ?? "";
  return String(value).slice(0, 500);
}
