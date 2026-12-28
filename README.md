# Du et Yourself

Build your own always-on AI agent at home. Pronounced "Do it Yourself".

This is an independent project. It is not affiliated with, endorsed by, or connected to Anthropic or its Claude Duet product.

## Repository layout

Everything lives in this repository, managed with npm workspaces. Run `npm ci` once at the root.

| Path | What it is |
| --- | --- |
| `orchestrator/` | Runs the bots, talks to Redis and the models, and serves the web UI and its API |
| `web/` (next pull request) | Web UI. A static export of Next.js, served by the Orchestrator |
| `deploy/` (planned) | Kubernetes manifests (kustomize) |
