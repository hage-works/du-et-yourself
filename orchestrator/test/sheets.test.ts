import assert from "node:assert/strict";
import { test } from "node:test";
import type { StoredRecord } from "../src/core/records.ts";
import { GoogleClient } from "../src/plugins/sheets/google.ts";
import { sheets } from "../src/plugins/sheets/plugin.ts";

type Sheet = { id: number; rows: string[][] };
type File = { id: string; name: string; appProperties: Record<string, string>; sheets: Map<string, Sheet> };

/** Google の API のうち、プラグインが使う部分だけをまねる。本物の Google では確かめていない。 */
class FakeGoogle {
  files: File[] = [];
  calls: string[] = [];
  failNextWrite: "before" | "after" | null = null;

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    this.calls.push(`${init?.method} ${url.pathname}`);
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "token", expires_in: 3600 });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.pathname === "/drive/v3/files") {
      if (init?.method === "POST") {
        const file: File = { id: `file${this.files.length}`, name: body.name, appProperties: body.appProperties, sheets: new Map([["Sheet1", { id: 0, rows: [] }]]) };
        this.files.push(file);
        return Response.json({ id: file.id });
      }
      const wanted = [...url.searchParams.get("q")!.matchAll(/key='(\w+)' and value='([^']*)'/g)];
      return Response.json({ files: this.files.filter((f) => wanted.every(([, k, v]) => f.appProperties[k!] === v)) });
    }
    const [, id, range] = /^\/v4\/spreadsheets\/(\w+)(?:\/values\/(.*)|:batchUpdate)?$/.exec(url.pathname)!;
    const file = this.files.find((f) => f.id === id)!;
    if (range) {
      const [, name, from] = /^(\w+)!([AC])2:/.exec(decodeURIComponent(range))!;
      const rows = file.sheets.get(name!)!.rows.slice(1);
      return Response.json(rows.length ? { values: from === "A" ? rows : rows.map((r) => r.slice(2, 4)) } : {});
    }
    if (init?.method === "GET") {
      return Response.json({ sheets: [...file.sheets].map(([title, s]) => ({ properties: { title, sheetId: s.id } })) });
    }
    const fail = this.failNextWrite;
    this.failNextWrite = null;
    if (fail === "before") return new Response("busy", { status: 503 });
    for (const { addSheet, appendCells } of body.requests) {
      if (addSheet) file.sheets.set(addSheet.properties.title, { id: addSheet.properties.sheetId, rows: [] });
      if (appendCells) {
        const sheet = [...file.sheets.values()].find((s) => s.id === appendCells.sheetId)!;
        for (const row of appendCells.rows) sheet.rows.push(row.values.map((v: { userEnteredValue: { stringValue: string } }) => v.userEnteredValue.stringValue));
      }
    }
    if (fail === "after") throw new TypeError("fetch failed");
    return Response.json({});
  };
}

function plugin(google: FakeGoogle) {
  return sheets({
    google: new GoogleClient({ clientId: "c", clientSecret: "s", refreshToken: "r" }, google.fetch),
    titlePrefix: "dey", signingKey: "key", timeZone: "Asia/Tokyo",
  });
}

function message(id: string, text: string, version = 1, at = Date.UTC(2026, 11, 28)): StoredRecord {
  return { table: "messages", id, version, at, json: JSON.stringify({ threadId: "t", role: "user", text, createdAt: at }) };
}

async function loadAll(store: ReturnType<typeof plugin>): Promise<StoredRecord[]> {
  const records: StoredRecord[] = [];
  for await (const record of store.load()) records.push(record);
  return records;
}

test("書き出した記録を、そのまま読み戻せる。長い記録と改行も崩れない", async () => {
  const google = new FakeGoogle();
  const records = [message("1", "=1+1\n次の行"), message("2", "長".repeat(100_000))];
  await plugin(google).append(records);
  assert.deepEqual(await loadAll(plugin(google)), records);
  assert.equal(google.files[0]?.name, "dey 2026-12");
  assert.ok(google.files[0]?.sheets.get("messages")?.rows.every((row) => row.every((cell) => cell.length <= 50_000)));
});

test("同じ記録は最新の版だけを読み戻す", async () => {
  const google = new FakeGoogle();
  await plugin(google).append([message("1", "古い", 1), message("1", "新しい", 2)]);
  assert.deepEqual((await loadAll(plugin(google))).map((r) => r.version), [2]);
});

test("届いたか分からない失敗の後に送り直しても、行は重複しない", async () => {
  const google = new FakeGoogle();
  const store = plugin(google);
  await store.append([message("1", "A")]);
  google.failNextWrite = "after";
  await assert.rejects(store.append([message("2", "B")]));
  await store.append([message("2", "B"), message("3", "C")]);
  assert.deepEqual(google.files[0]?.sheets.get("messages")?.rows.slice(1).map((row) => row[2]), ["1", "2", "3"]);
});

test("別の Pod が書き出しを引き継いでも、行は重複しない", async () => {
  const google = new FakeGoogle();
  await plugin(google).append([message("1", "A")]);
  await plugin(google).append([message("1", "A"), message("2", "B")]);
  assert.equal(google.files.length, 1);
  assert.equal(google.files[0]?.sheets.get("messages")?.rows.length, 3);
});

test("月ごとにファイルを分け、月の区切りは設定のタイムゾーンで決める", async () => {
  const google = new FakeGoogle();
  await plugin(google).append([message("1", "A", 1, Date.UTC(2026, 11, 31, 14)), message("2", "B", 1, Date.UTC(2026, 11, 31, 15))]);
  assert.deepEqual(google.files.map((f) => f.name), ["dey 2026-12", "dey 2027-01"]);
  assert.equal((await loadAll(plugin(google))).length, 2);
});

test("人が書き換えた行は読み戻さない", async (t) => {
  t.mock.method(console, "warn", () => {});
  const google = new FakeGoogle();
  await plugin(google).append([message("1", "A"), message("2", "B")]);
  const row = google.files[0]!.sheets.get("messages")!.rows[1]!;
  row[5] = row[5]!.replace("A", "書き換え");
  assert.deepEqual((await loadAll(plugin(google))).map((r) => r.id), ["2"]);
});

test("ふだんの書き出しは、1 回につき 1 回だけ Google を呼ぶ", async () => {
  const google = new FakeGoogle();
  const store = plugin(google);
  await store.append([message("1", "A")]);
  google.calls = [];
  await store.append([message("2", "B")]);
  assert.deepEqual(google.calls, ["POST /v4/spreadsheets/file0:batchUpdate"]);
});
