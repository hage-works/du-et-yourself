import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { PluginContext } from "@du-et-yourself/core/ports";
import { ConfigError } from "@du-et-yourself/core/settings";
import factory from "../src/index.ts";
import { slack } from "../src/plugin.ts";

/** Slack の代わりに、決めた返事をする。受け取った要求を集める。 */
async function serve(t: TestContext, status: number, answer: object) {
  const seen: { path: string; authorization: string | undefined; type: string | undefined; body: unknown }[] = [];
  const server = createServer(async (req, res) => {
    seen.push({ path: req.url!, authorization: req.headers.authorization, type: req.headers["content-type"], body: JSON.parse((await req.toArray()).join("")) });
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, api: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const to = new Map([["alice", "U0ALICE00"]]);
const notice = { text: "「天気」に、答えが出ました", url: "http://screen/chat/1" };

test("決めた人へ、1 つの投稿にまとめて送る", async (t) => {
  const { seen, api } = await serve(t, 200, { ok: true });
  const plugin = slack({ token: "xoxb-1", to, api });
  assert.equal(await plugin.send("alice", [notice, { ...notice, text: "「<!channel> & <b>」が終わりました" }]), true);
  assert.deepEqual(seen, [{
    path: "/chat.postMessage", authorization: "Bearer xoxb-1", type: "application/json; charset=utf-8",
    body: {
      channel: "U0ALICE00", unfurl_links: false, unfurl_media: false,
      text: "「天気」に、答えが出ました <http://screen/chat/1|開く>\n「&lt;!channel&gt; &amp; &lt;b&gt;」が終わりました <http://screen/chat/1|開く>",
    },
  }]);
});

test("届け先を決めていない人には送らない。1 つだけ書けば、全員の分をそこへ送る", async (t) => {
  const { seen, api } = await serve(t, 200, { ok: true });
  assert.equal(await slack({ token: "x", to, api }).send("bob", [notice]), false);
  assert.equal(seen.length, 0);
  assert.equal(await slack({ token: "x", to: "C0HOME000", api }).send("bob", [notice]), true);
  assert.equal((seen[0]!.body as { channel: string }).channel, "C0HOME000");
});

test("断られたら、わけを付けて失敗にする", async (t) => {
  const refused = await serve(t, 200, { ok: false, error: "channel_not_found" });
  await assert.rejects(slack({ token: "x", to, api: refused.api }).send("alice", [notice]), /channel_not_found/);
  const busy = await serve(t, 429, {});
  await assert.rejects(slack({ token: "x", to, api: busy.api }).send("alice", [notice]), /429/);
});

test("設定を、始める前に確かめる", () => {
  const context = { env: () => "xoxb-1" } as Partial<PluginContext> as PluginContext;
  assert.equal(factory.create({ to: { alice: "U0ALICE00" } }, context).name, "slack");
  assert.equal(factory.create({ to: "C0HOME000" }, context).name, "slack");
  for (const wrong of [{}, { to: "#general" }, { to: { alice: "@alice" } }, { to: ["U0ALICE00"] }, { to: "C0HOME000", token: "x" }]) {
    assert.throws(() => factory.create(wrong, context), ConfigError);
  }
});
