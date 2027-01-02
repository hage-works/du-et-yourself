import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import type { StoredRecord } from "@du-et-yourself/core/records";
import { GoogleClient, parseServiceAccount } from "../src/google.ts";
import factory from "../src/index.ts";
import { sheets } from "../src/plugin.ts";

type Sheet = { id: number; rows: string[][]; rowCount: number };

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = JSON.stringify({
  type: "service_account", client_email: "bot@example.iam.gserviceaccount.com", private_key_id: "key1",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
}, null, 2);

/** Google の API のうち、プラグインが使う部分だけをまねる。本物の Google では確かめていない。 */
class FakeGoogle {
  /** 人が作ったばかりの、空のスプレッドシート。 */
  tabs = new Map<string, Sheet>([["シート1", { id: 0, rows: [], rowCount: 1000 }]]);
  calls: string[] = [];
  assertions: string[] = [];
  shared = true;
  failNextWrite: "before" | "after" | null = null;

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    this.calls.push(`${init?.method} ${url.pathname}`);
    if (url.hostname === "oauth2.googleapis.com") {
      this.assertions.push(new URLSearchParams(String(init?.body)).get("assertion")!);
      return Response.json({ access_token: "token", expires_in: 3600 });
    }
    if (this.shared === false) return Response.json({ error: { status: "PERMISSION_DENIED" } }, { status: 403 });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const [, id, range] = /^\/v4\/spreadsheets\/([\w-]+)(?:\/values\/(.*)|:batchUpdate)?$/.exec(url.pathname)!;
    assert.equal(id, "book-1");
    if (range) {
      const [, name, from, first, last] = /^(\w+)!([AC])(\d+):[A-Z]+(\d*)$/.exec(decodeURIComponent(range))!;
      const { rows, rowCount } = this.tabs.get(name!)!;
      assert.ok(Number(last) <= rowCount, "シートの外は読めない");
      const values = rows.slice(Number(first) - 1, last ? Number(last) : undefined);
      return Response.json(values.length ? { values: from === "A" ? values : values.map((r) => r.slice(2, 4)) } : {});
    }
    if (init?.method === "GET") {
      return Response.json({ sheets: [...this.tabs].map(([title, s]) => ({ properties: { title, sheetId: s.id, gridProperties: { rowCount: s.rowCount } } })) });
    }
    const fail = this.failNextWrite;
    this.failNextWrite = null;
    if (fail === "before") return new Response("busy", { status: 503 });
    for (const { addSheet, appendCells } of body.requests) {
      if (addSheet) this.tabs.set(addSheet.properties.title, { id: addSheet.properties.sheetId, rows: [], rowCount: 1000 });
      if (appendCells) {
        const sheet = [...this.tabs.values()].find((s) => s.id === appendCells.sheetId)!;
        for (const row of appendCells.rows) sheet.rows.push(row.values.map((v: { userEnteredValue: { stringValue: string } }) => v.userEnteredValue.stringValue));
        sheet.rowCount = Math.max(sheet.rowCount, sheet.rows.length);
      }
    }
    if (fail === "after") throw new TypeError("fetch failed");
    return Response.json({});
  };
}

function plugin(google: FakeGoogle) {
  return sheets({
    google: new GoogleClient(parseServiceAccount(KEY), google.fetch), spreadsheetId: "book-1", signingKey: "key",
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
  assert.ok(google.tabs.get("messages")?.rows.every((row) => row.every((cell) => cell.length <= 50_000)));
});

test("日時はコンテナのタイムゾーンで書く。以前の UTC の行も読み戻せる", async (t) => {
  const before = process.env.TZ;
  t.after(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
  const google = new FakeGoogle();
  const at = Date.UTC(2026, 11, 31, 17, 26, 51, 120);
  process.env.TZ = "UTC";
  await plugin(google).append([message("1", "A", 1, at)]);
  process.env.TZ = "Asia/Tokyo";
  await plugin(google).append([message("2", "B", 1, at)]);
  assert.deepEqual(google.tabs.get("messages")?.rows.slice(1).map((row) => row[0]), ["2026-12-31T17:26:51.120+00:00", "2027-01-01T02:26:51.120+09:00"]);
  // これまでの版は、末尾に Z を付けた UTC で書いていた。
  google.tabs.get("messages")!.rows[1]![0] = "2026-12-31T17:26:51.120Z";
  assert.deepEqual((await loadAll(plugin(google))).map((record) => record.at), [at, at]);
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
  assert.deepEqual(google.tabs.get("messages")?.rows.slice(1).map((row) => row[2]), ["1", "2", "3"]);
});

test("別の Pod が書き出しを引き継いでも、行は重複しない", async () => {
  const google = new FakeGoogle();
  await plugin(google).append([message("1", "A")]);
  await plugin(google).append([message("1", "A"), message("2", "B")]);
  assert.equal(google.tabs.get("messages")?.rows.length, 3);
});

test("記録の月が違っても、渡された 1 つのファイルに書く。人が作ったシートには触らない", async () => {
  const google = new FakeGoogle();
  await plugin(google).append([message("1", "A", 1, Date.UTC(2026, 11, 31)), message("2", "B", 1, Date.UTC(2027, 1, 1))]);
  assert.deepEqual([...google.tabs.keys()], ["シート1", "channels", "threads", "messages", "tasks", "llm_calls", "task_steps", "approvals", "memories", "schedules", "watches", "files"]);
  assert.deepEqual(google.tabs.get("シート1")?.rows, []);
  assert.equal((await loadAll(plugin(google))).length, 2);
});

test("行が多いときは、分けて読み戻す", async () => {
  const google = new FakeGoogle();
  const records = Array.from({ length: 4_500 }, (_, i) => message(String(i), "A"));
  await plugin(google).append(records);
  google.calls = [];
  assert.deepEqual(await loadAll(plugin(google)), records);
  assert.equal(google.calls.filter((call) => call.includes("/values/messages")).length, 3);
});

test("まだ何も書いていないファイルからは、0 件を読み戻す", async () => {
  assert.deepEqual(await loadAll(plugin(new FakeGoogle())), []);
});

test("共有されていないファイルは、読み書きとも失敗として伝える", async () => {
  const google = new FakeGoogle();
  google.shared = false;
  await assert.rejects(plugin(google).append([message("1", "A")]), /403/);
  await assert.rejects(loadAll(plugin(google)), /403/);
});

test("サービスアカウントの鍵で署名して、アクセストークンを受け取る", async () => {
  const google = new FakeGoogle();
  await plugin(google).append([message("1", "A")]);
  assert.equal(google.assertions.length, 1);
  const [header, claims, signature] = google.assertions[0]!.split(".");
  assert.ok(verify("sha256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature!, "base64url")));
  const { iss, scope, aud, iat, exp } = JSON.parse(Buffer.from(claims!, "base64url").toString());
  assert.deepEqual([iss, scope, aud, exp - iat], [
    "bot@example.iam.gserviceaccount.com", "https://www.googleapis.com/auth/spreadsheets", "https://oauth2.googleapis.com/token", 3600,
  ]);
});

test("鍵や ID の形が違うときは、始める前に断る。鍵の中身はエラーに載せない", () => {
  const create = (key: string, spreadsheetId: string) =>
    factory.create({ spreadsheetId }, { env: () => key, sessions: { appendSession: async () => {}, loadSession: async () => [] }, shared: { set: async () => {}, get: async () => null, delete: async () => {}, increment: async () => 1 }, busy: async () => false, file: async () => null });
  assert.equal(create(KEY, "book-1").name, "sheets");
  assert.throws(() => create(KEY, "https://docs.google.com/spreadsheets/d/book-1/edit"), /spreadsheetId/);
  for (const broken of ["秘密の中身", KEY.slice(0, 300), JSON.stringify({ type: "authorized_user" })]) {
    assert.throws(() => create(broken, "book-1"), (error: Error) => /GOOGLE_SERVICE_ACCOUNT_KEY/.test(error.message) && !error.cause && !error.message.includes("秘密"));
  }
});

test("人が書き換えた行は読み戻さない", async (t) => {
  t.mock.method(console, "warn", () => {});
  const google = new FakeGoogle();
  await plugin(google).append([message("1", "A"), message("2", "B")]);
  const row = google.tabs.get("messages")!.rows[1]!;
  row[5] = row[5]!.replace("A", "書き換え");
  assert.deepEqual((await loadAll(plugin(google))).map((r) => r.id), ["2"]);
});

test("ふだんの書き出しは、1 回につき 1 回だけ Google を呼ぶ", async () => {
  const google = new FakeGoogle();
  const store = plugin(google);
  await store.append([message("1", "A")]);
  google.calls = [];
  await store.append([message("2", "B")]);
  assert.deepEqual(google.calls, ["POST /v4/spreadsheets/book-1:batchUpdate"]);
});
