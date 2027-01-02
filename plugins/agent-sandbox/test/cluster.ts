import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** SandboxClaim だけを知っている Kubernetes の API の代わり。借りると、少し後につなげるようになる。 */
export async function startCluster(t: { after(run: () => unknown): void }) {
  const claims = new Map<string, any>();
  const asked: string[] = [];
  /** stuck にすると、借りてもつなげるようにならない。 */
  const cluster = { claims, asked, stuck: false, url: "" };
  const server = createServer(async (request, response) => {
    const body = (await request.toArray()).join("");
    const send = (code: number, value: unknown) => response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(value));
    const url = new URL(request.url!, "http://x");
    const match = /^\/apis\/extensions\.agents\.x-k8s\.io\/v1beta1\/namespaces\/work\/sandboxclaims(?:\/(.+))?$/.exec(url.pathname);
    if (!match) return send(403, { message: "forbidden" });
    const name = match[1];
    if (request.method === "GET" && !name) {
      assert.equal(url.searchParams.get("labelSelector"), "app.kubernetes.io/managed-by=du-et-yourself");
      return send(200, { items: [...claims.values()] });
    }
    if (request.method === "GET") return claims.has(name!) ? send(200, claims.get(name!)) : send(404, {});
    if (request.method === "DELETE") {
      const claim = claims.get(name!);
      if (!claim) return send(404, {});
      asked.push(`返す ${name}`);
      claim.metadata.deletionTimestamp = new Date().toISOString();
      setTimeout(() => claims.delete(name!), 30);
      return send(200, {});
    }
    const claim = JSON.parse(body);
    if (claims.has(claim.metadata.name)) return send(409, {});
    asked.push(`借りる ${claim.metadata.name} ${claim.spec.warmPoolRef.name}`);
    claim.metadata.creationTimestamp = new Date().toISOString();
    claim.status = { conditions: [{ type: "Ready", status: "False", reason: "QuotaExceeded", message: "上限です" }] };
    claims.set(claim.metadata.name, claim);
    const sandbox = { name: `${claim.metadata.name}-${asked.length}`, podIPs: ["127.0.0.1"] };
    if (!cluster.stuck) setTimeout(() => { claim.status = { conditions: [{ type: "Ready", status: "True", reason: "Ready", message: "" }], sandbox }; }, 30);
    send(201, claim);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  cluster.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return cluster;
}
