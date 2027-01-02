import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "@du-et-yourself/core/http/app";
import { createNodeServer } from "@du-et-yourself/core/http/node";
import { loadSite } from "@du-et-yourself/core/http/site";
import { ModelCatalog } from "@du-et-yourself/core/models";
import type { ModelPlugin } from "@du-et-yourself/core/ports";
import { RedisStore } from "@du-et-yourself/core/redis/store";
import { Chrome } from "./chrome.ts";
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
    quota: async () => ({
      windows: [{ label: "5 時間", usedPercent: 38, resetsAt: Date.now() + 2 * 3_600_000 }, { label: "週", usedPercent: 84, resetsAt: Date.now() + 70 * 3_600_000 }],
      credits: { remaining: null, note: "残っていません" }, asOf: Date.now() - 120_000,
    }),
  }],
  ["home", model("llama-server")],
]);
const port = 8097;
const origin = `http://localhost:${port}`;
const server = createNodeServer(createApp({
  store, config, models: new ModelCatalog(store, config, plugins), plugins, auth: null, allowedHosts: [`localhost:${port}`], site: await loadSite(join(import.meta.dirname, "../../web/out")),
}));
await new Promise<void>((resolve) => server.listen(port, resolve));

const SIZES = { pc: { width: 1280, height: 860 }, phone: { width: 390, height: 844 } };
const PAGES: { name: string; path: string; ready: string; then?: string }[] = [
  { name: "home", path: "/", ready: ".threads a" },
  { name: "channel", path: paths.channel, ready: ".approval.waiting" },
  { name: "channel-top", path: paths.channel, ready: ".approval.waiting", then: "document.querySelector('.scroller').scrollTop = 0" },
  { name: "channel-tools", path: paths.channel, ready: ".approval.waiting", then: "document.querySelectorAll('.channel-tools > details').forEach((d) => { d.open = true })" },
  { name: "approval", path: paths.asking, ready: ".approval.waiting" },
  { name: "thread-top", path: paths.asking, ready: ".approval.waiting", then: "document.querySelector('.scroller').scrollTop = 0; document.querySelector('.steps details').open = true" },
  { name: "working", path: paths.working, ready: ".steps" },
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
      for (const { name, path, ready, then } of PAGES) {
        if (scheme === "dark" && !["channel", "approval"].includes(name)) continue;
        await chrome.resize(width, height, scheme, size === "phone");
        await chrome.open(origin + path, ready);
        if (then) await chrome.evaluate(then);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await writeFile(join(folder, `${size}-${name}${scheme === "dark" ? "-dark" : ""}.png`), await chrome.capture());
        // 横にはみ出す部品は、画像で見落としやすいので、ここでも確かめる。
        const wide = await chrome.evaluate(`[...document.querySelectorAll("body *")].filter((e) => {
          const { right, width } = e.getBoundingClientRect();
          if (width === 0 || right <= innerWidth + 1) return false;
          for (let p = e.parentElement; p; p = p.parentElement) if (getComputedStyle(p).overflowX !== "visible") return false;
          return true;
        }).map((e) => e.tagName + "." + e.className).slice(0, 5).join(", ")`);
        if (wide) problems.push(`${size} ${name}: 横にはみ出しています: ${wide}`);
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
if (problems.length > 0) throw new Error(problems.join("\n"));
