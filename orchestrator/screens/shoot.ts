import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "@du-et-yourself/core/http/app";
import { createNodeServer } from "@du-et-yourself/core/http/node";
import { loadSite } from "@du-et-yourself/core/http/site";
import { ModelCatalog } from "@du-et-yourself/core/models";
import { fillOptions } from "@du-et-yourself/core/options";
import { MODELS } from "@du-et-yourself/plugin-claude-pro/models";
import type { ModelPlugin } from "@du-et-yourself/core/ports";
import { RedisStore } from "@du-et-yourself/core/redis/store";
import { Chrome } from "./chrome.ts";
import { faults } from "./faults.ts";
import { config, seed } from "./seed.ts";

/**
 * 書き出した画面（web/out）を本物の Chrome で開き、パソコンとスマホの幅で撮る。中身は作り物（seed.ts）。
 * 使い方: node screens/shoot.ts 置く場所（CHROME に、Chrome の場所を入れる）
 */
const folder = process.argv[2] ?? "screens-out";
const store = await RedisStore.connect(process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379", `screens:${randomUUID()}:`);
const paths = await seed(store);
const model = (name: string): ModelPlugin => ({ name, tools: [], run: async () => ({ kind: "failed", reason: "見本です", usage: null, costUsd: null }) });
const plugins = new Map<string, ModelPlugin>([
  ["claude", {
    ...model("claude-pro"),
    models: MODELS,
    refused: async () => ({ "claude-opus-5-5": "この契約では使えません" }),
    quota: async () => ({
      windows: [{ label: "5 時間", usedPercent: 38, resetsAt: Date.now() + 2 * 3_600_000 }, { label: "週", usedPercent: 84, resetsAt: Date.now() + 70 * 3_600_000 }],
      credits: { remaining: null, note: "残っていません" }, asOf: Date.now() - 120_000,
    }),
  }],
  ["home", model("llama-server")],
]);
fillOptions(config, plugins);
const port = 8097;
const origin = `http://localhost:${port}`;
const server = createNodeServer(createApp({
  store, config, models: new ModelCatalog(store, config, plugins), plugins, auth: null, allowedHosts: [`localhost:${port}`], site: await loadSite(join(import.meta.dirname, "../../web/out")),
}));
await new Promise<void>((resolve) => server.listen(port, resolve));

const SIZES = { pc: { width: 1280, height: 860 }, phone: { width: 390, height: 844 } };
const PROBLEM = "notices:problem:slack";
const PAGES: { name: string; path: string; ready: string; then?: string; problem?: string }[] = [
  { name: "home", path: "/", ready: ".threads a" },
  { name: "notice-problem", path: "/", ready: ".status .error", then: "document.querySelector('.status .error').scrollIntoView()", problem: "Slack が投稿を断りました: channel_not_found" },
  { name: "home-new", path: "/#new", ready: ".threads a" },
  { name: "channel", path: paths.channel, ready: ".approval.waiting" },
  { name: "channel-top", path: paths.channel, ready: ".approval.waiting", then: "document.querySelector('.scroller').scrollTop = 0" },
  { name: "channel-tools", path: paths.channel, ready: ".approval.waiting", then: "document.querySelectorAll('.channel-tools > details').forEach((d) => { d.open = true })" },
  { name: "approval", path: paths.asking, ready: ".approval.waiting" },
  { name: "thread-top", path: paths.asking, ready: ".approval.waiting", then: "document.querySelector('.scroller').scrollTop = 0; document.querySelector('.steps details').open = true" },
  // 閉じた一覧は中身が写らないので、開いた形にして撮る。
  { name: "models", path: paths.channel, ready: ".models select", then: "document.querySelectorAll('.models select').forEach((s) => { s.size = s.options.length })" },
  { name: "working", path: paths.working, ready: ".steps" },
  { name: "memory", path: "/memory", ready: ".memories li" },
  { name: "schedule", path: "/schedule", ready: ".memories li" },
  { name: "watched", path: paths.watched, ready: ".message.event" },
  { name: "channel-memory", path: paths.channel, ready: ".approval.waiting", then: "document.querySelectorAll('.channel-tools > details')[1].open = true" },
  { name: "new-channel", path: "/channel/new", ready: ".channel-form select" },
];

await mkdir(folder, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), "screens-"));
const chrome = await Chrome.start(spawn(process.env.CHROME ?? "google-chrome", [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "--lang=ja", "about:blank",
]));
const problems: string[] = [];
try {
  for (const [size, { width, height }] of Object.entries(SIZES)) {
    for (const scheme of ["light", "dark"] as const) {
      for (const { name, path, ready, then, problem } of PAGES) {
        if (scheme === "dark" && !["channel", "approval", "memory", "schedule"].includes(name)) continue;
        await (problem ? store.shared.set(PROBLEM, problem, 60) : store.shared.delete(PROBLEM));
        await chrome.resize(width, height, scheme, size === "phone");
        await chrome.open(origin + path, ready);
        if (then) await chrome.evaluate(then);
        await new Promise((resolve) => setTimeout(resolve, 300));
        // 画像はだれでも見られる場所に置く。作り物でない住所が写るなら、撮らずに止める。
        const real = /\b\d{1,3}(\.\d{1,3}){3}\b|[\w.-]+@[\w-]+\.\w+|https?:\/\/(?!github\.com\/octo\/)\S+/.exec(await chrome.evaluate("document.body.innerText"));
        if (real) throw new Error(`${name} に、作り物でない住所が写ります: ${real[0]}`);
        await writeFile(join(folder, `${size}-${name}${scheme === "dark" ? "-dark" : ""}.png`), await chrome.capture());
        for (const fault of await chrome.evaluate(`(${faults})()`) as string[]) problems.push(`${size} ${scheme} ${name}: ${fault}`);
      }
    }
  }
} finally {
  await chrome.stop();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  server.close();
  server.closeAllConnections();
  await store.close();
}
if (problems.length > 0) throw new Error(`画面に直すところがあります\n${problems.join("\n")}`);
