import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import type { Config } from "@du-et-yourself/core/config";
import { DEFAULT_FILE_LIMITS } from "@du-et-yourself/core/files";
import type { PluginContext } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import { createAuth, createBackingStore, createModels, createNotifiers, createTools } from "../src/plugins.ts";

const serviceAccount = JSON.stringify({
  type: "service_account", client_email: "bot@example.iam.gserviceaccount.com", private_key_id: "key1",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }),
});

const context: PluginContext = {
  env: (name) => (name === "GOOGLE_SERVICE_ACCOUNT_KEY" ? serviceAccount : name),
  sessions: { appendSession: async () => {}, loadSession: async () => [] },
  shared: { set: async () => {}, get: async () => null, delete: async () => {}, increment: async () => 1 },
  file: async () => null,
  busy: async () => false,
};

function config(model: string, store: Config["store"]): Config {
  return { bots: [], tools: {}, channels: { lead: "", work: "" }, models: { main: { plugin: model, model: "m", maxRunsPerDay: 1, settings: {} } }, files: DEFAULT_FILE_LIMITS, store, auth: { plugin: "none", settings: {} } };
}

test("config.yaml に書いた名前でプラグインを選ぶ", () => {
  const chosen = config("claude-pro", { plugin: "sheets", settings: { spreadsheetId: "x" } });
  assert.equal(createModels(chosen, context).get("main")?.name, "claude-pro");
  assert.equal(createBackingStore(chosen, context)?.name, "sheets");
  assert.equal(createBackingStore(config("claude-pro", { plugin: "none", settings: {} }), context), null);
});

test("知らないプラグインと、プラグインの知らない設定は、始める前に断る", () => {
  assert.throws(() => createModels(config("gpt", { plugin: "none", settings: {} }), context), ConfigError);
  assert.throws(() => createBackingStore(config("claude-pro", { plugin: "mysql", settings: {} }), context), ConfigError);
  assert.throws(() => createBackingStore(config("claude-pro", { plugin: "sheets", settings: { title: "x" } }), context), ConfigError);
});

test("認証は、none と明示したときだけ外れる", () => {
  const base = config("claude-pro", { plugin: "none", settings: {} });
  assert.equal(createAuth(base, context), null);
  assert.equal(createAuth({ ...base, auth: { plugin: "password", settings: { users: [{ id: "alice" }] } } }, context)?.name, "password");
  assert.throws(() => createAuth({ ...base, auth: { plugin: "oidc", settings: {} } }, context), ConfigError);
});

test("モデルのプラグインが対応していない道具を Bot に持たせたら、始める前に断る", () => {
  const base = config("claude-pro", { plugin: "none", settings: {} });
  const bot = { id: "b", name: "B", llm: "main", systemPrompt: "s", toolsets: [], maxSteps: 1 };
  createModels({ ...base, bots: [{ ...bot, tools: ["web"] }] }, context);
  assert.throws(() => createModels({ ...base, bots: [{ ...bot, tools: ["shell" as "web"] }] }, context), ConfigError);
});

test("道具のプラグインも、config.yaml に書いた名前で選ぶ", () => {
  const base = config("claude-pro", { plugin: "none", settings: {} });
  const tools = (plugin: string) => ({ ...base, tools: { hub: { plugin, approval: {}, settings: { repositories: ["octo/app"] } } } });
  assert.equal(createTools(tools("github"), context).get("hub")?.name, "github");
  assert.throws(() => createTools(tools("gitlab"), context), ConfigError);
});

test("知らせのプラグインは、notices に書いたときだけ作る", () => {
  const base = config("claude-pro", { plugin: "none", settings: {} });
  const notices = (plugin: string) => ({ ...base, notices: { url: "http://screen", through: [{ plugin, settings: { to: "C0HOME000" } }] } });
  assert.deepEqual(createNotifiers(base, context), []);
  assert.deepEqual(createNotifiers(notices("slack"), context).map(({ name }) => name), ["slack"]);
  assert.throws(() => createNotifiers(notices("pager"), context), ConfigError);
});
