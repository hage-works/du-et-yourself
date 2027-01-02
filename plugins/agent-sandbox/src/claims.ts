import { ApiException, CustomObjectsApi, type KubeConfig } from "@kubernetes/client-node";

/** agent-sandbox の拡張（https://agent-sandbox.sigs.k8s.io/docs/api/）の、使う所だけの型。 */
type SandboxClaim = {
  metadata: { name: string; creationTimestamp?: string; deletionTimestamp?: string };
  spec: { warmPoolRef: { name: string } };
  status?: {
    conditions?: { type: string; status: string; reason: string; message: string }[];
    sandbox?: { name?: string; podIPs?: string[] };
  };
};

/** 借りている（か、借りようとしている）Pod 1 つ。 */
export type Claim = {
  name: string;
  pool: string;
  createdAt: number;
  /** 返している途中。 */
  leaving: boolean;
  /** つなげるようになったら入る。id は Pod ごとに違う。 */
  ready: { host: string; id: string } | null;
  /** まだつなげない理由。 */
  reason: string;
};

const GROUP = { group: "extensions.agents.x-k8s.io", version: "v1beta1", plural: "sandboxclaims" };
const OWNER = { "app.kubernetes.io/managed-by": "du-et-yourself" };

/** Kubernetes に、決めたひな形の Pod を 1 つ借りることと返すことだけを頼む。Pod そのものには触れない。 */
export class Claims {
  private readonly api: CustomObjectsApi;
  private readonly namespace: string;

  constructor(config: KubeConfig, namespace: string) {
    this.api = config.makeApiClient(CustomObjectsApi);
    this.namespace = namespace;
  }

  async list(): Promise<Claim[]> {
    const { items } = (await this.api.listNamespacedCustomObject({
      ...GROUP, namespace: this.namespace, labelSelector: Object.entries(OWNER).map((pair) => pair.join("=")).join(","),
    })) as { items: SandboxClaim[] };
    return items.map(viewOf);
  }

  async get(name: string): Promise<Claim | null> {
    return ignoring(404, async () => viewOf((await this.api.getNamespacedCustomObject({ ...GROUP, namespace: this.namespace, name })) as SandboxClaim));
  }

  /** expiresAt は、返し忘れたときに Kubernetes の側で片付ける時刻。同じ名前がもうあれば、何もしない。 */
  async create(name: string, pool: string, expiresAt: number): Promise<void> {
    await ignoring(409, () => this.api.createNamespacedCustomObject({
      ...GROUP, namespace: this.namespace,
      body: {
        apiVersion: `${GROUP.group}/${GROUP.version}`, kind: "SandboxClaim",
        metadata: { name, namespace: this.namespace, labels: OWNER },
        spec: { warmPoolRef: { name: pool }, lifecycle: { shutdownTime: new Date(expiresAt).toISOString(), shutdownPolicy: "Delete" } },
      },
    }));
  }

  async delete(name: string): Promise<void> {
    await ignoring(404, () => this.api.deleteNamespacedCustomObject({ ...GROUP, namespace: this.namespace, name }));
  }
}

function viewOf({ metadata, spec, status }: SandboxClaim): Claim {
  const condition = status?.conditions?.find(({ type }) => type === "Ready");
  const [host] = status?.sandbox?.podIPs ?? [];
  return {
    name: metadata.name,
    pool: spec.warmPoolRef.name,
    createdAt: Date.parse(metadata.creationTimestamp ?? "") || Date.now(),
    leaving: metadata.deletionTimestamp !== undefined,
    ready: condition?.status === "True" && host !== undefined ? { host, id: `${status?.sandbox?.name}@${host}@${metadata.creationTimestamp}` } : null,
    reason: condition ? `${condition.reason}: ${condition.message}` : "Kubernetes からの返事がまだありません",
  };
}

async function ignoring<T>(code: number, call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ApiException && error.code === code) return null;
    throw error;
  }
}
