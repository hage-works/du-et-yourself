import { readFile } from "node:fs/promises";
import { parseRelayConfig } from "./config.ts";
import { createRelay } from "./server.ts";

const { GITHUB_TOKEN: token, THREAD_PASS_SECRET: passSecret, RELAY_CONFIG_PATH: path = "relay.yaml", PORT: port = "8081" } = process.env;
if (!token) throw new Error("環境変数 GITHUB_TOKEN を設定してください");

const log = (message: string) => console.log(JSON.stringify({ at: new Date().toISOString(), message }));
const { hosts, ...git } = parseRelayConfig(await readFile(path, "utf8"));
const server = createRelay({ upstream: "https://github.com", token, ...git, ...(passSecret && { passSecret }) }, { hosts, log });
server.listen(Number(port), () => log(`中継を始めました（${port} 番）`));
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit());
    // つないだままの通信が終わるのを、少しだけ待つ。
    setTimeout(() => process.exit(), 10_000).unref();
  });
}
