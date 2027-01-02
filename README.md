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
| `plugins/ssh/` | Tool plugin: a shell and files on a machine reached over SSH |
| `plugins/agent-sandbox/` | Tool plugin: the same shell and files, on a Kubernetes Pod borrowed for each conversation |
| `plugins/github/` | Tool plugin: reads GitHub, opens pull requests, and watches them |
| `plugins/notion/` | Tool plugin: reads Notion, adds pages to one data source, and edits pages |
| `plugins/tavily/` | Tool plugin: web search and page reading, for models whose provider has neither |
| `plugins/sheets/` | Backing store plugin: Google Sheets |
| `plugins/password/` | Auth plugin: a username and password for each user |
| `orchestrator/` | The program that runs in the cluster. Puts the core and the plugins together |
| `orchestrator/eval/` | Evaluation: runs tasks to measure whether the home LLM can finish work by using tools, with the same model plugin, tools, approvals, and relay as production |
| `relay/` | The only way out of the machine the bots work on. Holds the GitHub token so that machine does not have to |
| `web/` | Web UI. A static export of Next.js, served by the Orchestrator |
| `deploy/` | Kubernetes manifests (kustomize) |

A plugin may depend on the core, never the other way around. pnpm only lets a package import what its own `package.json` lists, so importing a plugin from the core fails.

Requires Node.js 26 and pnpm. Run `pnpm install` once at the root. `pnpm run check` type-checks, `pnpm run build` exports the web UI to `web/out`, and `pnpm test` runs the tests.
