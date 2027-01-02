#!/usr/bin/env bash
# 使い捨ての Kubernetes（kind）に、deploy/example-sandbox の見本をそのまま置き、会話ごとに Pod を借りる作業環境を確かめる。
# 使い方: orchestrator/cluster/run.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "${here}/../.." && pwd)"
name=du-et-yourself-test
work="$(mktemp -d)"
release=https://github.com/kubernetes-sigs/agent-sandbox/releases/download/v1.0.15/sandbox-with-extensions.yaml

finish() {
  local code=$?
  if [[ ${code} -ne 0 ]]; then
    kubectl get pods,sandboxclaims,sandboxes --all-namespaces --output wide || true
    kubectl get events --namespace du-et-yourself-workspaces || true
    kubectl logs --namespace du-et-yourself --selector app.kubernetes.io/name=orchestrator --tail 40 || true
    kubectl logs --namespace du-et-yourself --selector app.kubernetes.io/name=relay --tail 40 || true
    kubectl exec --namespace du-et-yourself deployment/relay -- node -e '
      const { lookup } = require("node:dns/promises"), { connect } = require("node:net");
      lookup("registry.npmjs.org", { all: true }).then((all) => all.forEach(({ address }) => {
        const at = Date.now(), socket = connect({ host: address, port: 443, timeout: 5000 });
        const tell = (what) => { console.log(address, what, Date.now() - at); socket.destroy(); };
        socket.on("connect", () => tell("ok")).on("error", (e) => tell(e.code)).on("timeout", () => tell("timeout"));
      }))' || true
    kubectl logs --namespace agent-sandbox-system deployment/agent-sandbox-controller --tail 40 || true
  fi
  kind delete cluster --name "${name}" || true
  rm -rf "${work}"
}
trap finish EXIT

kind create cluster --name "${name}" --wait 120s
docker build --quiet --tag du-et-yourself-test:1 "${root}"
docker build --quiet --tag workspace-test:1 "${root}/deploy/example-sandbox/image"
kind load docker-image --name "${name}" du-et-yourself-test:1 workspace-test:1

kubectl apply --server-side --filename "${release}" >/dev/null
kubectl patch deployment agent-sandbox-controller --namespace agent-sandbox-system --type json --patch '[
  {"op": "add", "path": "/spec/template/spec/containers/0/args/-", "value": "--namespace=du-et-yourself-workspaces"},
  {"op": "add", "path": "/spec/template/spec/containers/0/args/-", "value": "--leader-election-namespace=agent-sandbox-system"}]'

# 見本の REPLACE を埋める。
cp -r "${root}/deploy" "${work}/deploy"
sample="${work}/deploy/example-sandbox"
api_server="$(kubectl get endpoints kubernetes --output 'jsonpath={.subsets[0].addresses[0].ip}')"
relay_ip=10.96.100.100
ssh-keygen -q -t ed25519 -N '' -C '' -f "${work}/host"
ssh-keygen -q -t ed25519 -N '' -C '' -f "${work}/user"
host_key="$(cut -d ' ' -f 1,2 "${work}/host.pub")"
sed -i "s|value: REPLACE|value: ${relay_ip}|; s|newTag: REPLACE|newName: du-et-yourself-test\n    newTag: '1'|" "${sample}/orchestrator/kustomization.yaml"
sed -i "s|192.0.2.1/32|${api_server}/32|" "${sample}/orchestrator/api-server.yaml"
sed -i "s|ip: REPLACE|ip: ${relay_ip}|; s|image: REPLACE|image: workspace-test:1|" "${sample}/workspaces/typescript.yaml"
sed -i 's|pods: "4"|pods: "2"|' "${sample}/workspaces/namespace.yaml"
sed -i 's|value: local-path|value: standard|' "${work}/deploy/example/kustomization.yaml"
{
  cat <<'YAML'
models:
  home: { plugin: llama-server, url: "http://llm:8080", model: fake, maxRunsPerDay: 1000 }
bots:
  - { id: engineer, name: エンジニア, llm: home, systemPrompt: 確認用, tools: [workspace] }
store: { plugin: none }
auth: { plugin: none }
YAML
  sed '/^  github:/,$d' "${sample}/orchestrator/tools.yaml" \
    | sed "s|ssh-ed25519 REPLACE|${host_key}|; s|user: REPLACE|user: bot|; s|max: 4|max: 2|; s|parallel: 4|parallel: 2|"
} > "${work}/deploy/example/config.yaml"

kubectl apply --filename "${root}/deploy/base/namespace.yaml"
kubectl create secret generic orchestrator --namespace du-et-yourself --from-literal=LLAMA_SERVER_API_KEY=dummy \
  --from-literal=THREAD_PASS_SECRET=dummy-secret --from-file=WORKSPACE_SSH_KEY="${work}/user"
kubectl create secret generic relay --namespace du-et-yourself --from-literal=GITHUB_TOKEN=dummy --from-literal=THREAD_PASS_SECRET=dummy-secret
kubectl apply --kustomize "${sample}/workspaces"
kubectl create secret generic workspace-sshd --namespace du-et-yourself-workspaces \
  --from-file=ssh_host_ed25519_key="${work}/host" --from-file=authorized_keys="${work}/user.pub"

# 家の LLM の代わり。
kubectl create configmap llm --namespace du-et-yourself --from-file="${here}/llm.ts"
kubectl apply --namespace du-et-yourself --filename - <<'YAML'
apiVersion: v1
kind: Pod
metadata: { name: llm, labels: { app: llm } }
spec:
  securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: llm
      image: du-et-yourself-test:1
      command: [node, /llm/llm.ts]
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      volumeMounts: [{ name: llm, mountPath: /llm }]
  volumes: [{ name: llm, configMap: { name: llm } }]
---
apiVersion: v1
kind: Service
metadata: { name: llm }
spec: { selector: { app: llm }, ports: [{ port: 8080 }] }
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: llm }
spec: { podSelector: { matchLabels: { app: llm } }, policyTypes: [Ingress], ingress: [{ ports: [{ port: 8080 }] }] }
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: orchestrator-to-llm }
spec:
  podSelector: { matchLabels: { app.kubernetes.io/name: orchestrator } }
  policyTypes: [Egress]
  egress: [{ to: [{ podSelector: { matchLabels: { app: llm } } }], ports: [{ port: 8080 }] }]
YAML
kubectl apply --kustomize "${sample}/orchestrator"

kubectl rollout status deployment/agent-sandbox-controller --namespace agent-sandbox-system --timeout 180s
kubectl rollout status statefulset/redis deployment/relay --namespace du-et-yourself --timeout 180s
kubectl wait pod/llm --for condition=Ready --namespace du-et-yourself --timeout 60s
kubectl rollout status deployment/orchestrator --namespace du-et-yourself --timeout 180s

kubectl port-forward --namespace du-et-yourself service/orchestrator 8080:8080 >/dev/null &
forward=$!
for _ in $(seq 30); do curl --silent --fail http://localhost:8080/healthz >/dev/null && break; sleep 1; done
redis_ip="$(kubectl get pod redis-0 --namespace du-et-yourself --output 'jsonpath={.status.podIP}')"
ORIGIN=http://localhost:8080 REDIS_IP="${redis_ip}" API_SERVER="${api_server}" node "${here}/drive.ts"
kill "${forward}"
