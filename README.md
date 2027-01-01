# Du et Yourself

Build your own always-on AI agent at home. Pronounced "Do it Yourself".

This is an independent project. It is not affiliated with, endorsed by, or connected to Anthropic or its Claude Duet product.

## Repository layout

Everything lives in this repository, managed with pnpm workspaces.

| Path | What it is |
| --- | --- |
| `core/` | Runs the bots and talks to Redis. Defines the interfaces for plugins, and knows none of them |
| `plugins/claude-pro/` | Model plugin: Claude, through the Claude Agent SDK |
| `plugins/llama-server/` | Model plugin: a local model, through llama.cpp's llama-server |
| `plugins/sheets/` | Backing store plugin: Google Sheets |
| `plugins/password/` | Auth plugin: a username and password for each user |
| `orchestrator/` | The program that runs in the cluster. Puts the core and the plugins together |
| `web/` | Web UI. A static export of Next.js, served by the Orchestrator |
| `deploy/` | Kubernetes manifests (kustomize) |

A plugin may depend on the core, never the other way around. pnpm only lets a package import what its own `package.json` lists, so importing a plugin from the core fails.

Requires Node.js 26 and pnpm. Run `pnpm install` once at the root. `pnpm run check` type-checks, `pnpm run build` exports the web UI to `web/out`, and `pnpm test` runs the tests.
