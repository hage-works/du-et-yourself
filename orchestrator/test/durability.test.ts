import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { newId } from "../src/core/id.ts";
import { NotDurableError, RedisStore } from "../src/redis/store.ts";
import { say, texts } from "./helpers.ts";

const binary = process.env.TEST_REDIS_SERVER;

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  return port;
}

async function startRedis(port: number, dir: string, appendonly: "yes" | "no"): Promise<ChildProcess> {
  const child = spawn(binary!, ["--port", String(port), "--dir", dir, "--appendonly", appendonly, "--appendfsync", "everysec", "--save", ""]);
  for await (const chunk of child.stdout!) if (String(chunk).includes("Ready to accept connections")) break;
  return child;
}

async function kill(child: ChildProcess): Promise<void> {
  child.kill("SIGKILL");
  await once(child, "exit");
}

test("Redis を強制終了しても、確認済みの記録と待っている指示が残る", { skip: !binary && "TEST_REDIS_SERVER がありません" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dey-redis-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await freePort();
  let redis = await startRedis(port, dir, "yes");
  t.after(() => kill(redis).catch(() => {}));
  const store = await RedisStore.connect(`redis://127.0.0.1:${port}`);
  t.after(() => store.close());

  const thread = await say(store, "残る指示");
  await store.confirmDurable();
  await kill(redis);
  redis = await startRedis(port, dir, "yes");

  assert.deepEqual(await texts(store, thread, "user"), ["残る指示"]);
  assert.equal((await store.claim(newId(), 1000))?.threadId, thread);
});

test("ディスクに残らない設定の Redis では、確認が失敗する", { skip: !binary && "TEST_REDIS_SERVER がありません" }, async (t) => {
  const port = await freePort();
  const redis = await startRedis(port, tmpdir(), "no");
  const store = await RedisStore.connect(`redis://127.0.0.1:${port}`);
  t.after(async () => {
    await store.close();
    await kill(redis);
  });
  await assert.rejects(store.confirmDurable(200), NotDurableError);
});
