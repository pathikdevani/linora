# Linora

Linora is a fast, open-source alternative to Figma and Penpot: a WebGL canvas, realtime multiplayer, Postgres persistence and an MCP server so AI agents can draw with you.

> **Alpha:** Linora is early. Drawing and editing, realtime multiplayer, Postgres persistence and the MCP server work today, but many features are still to be built, for example images, gradients, frame clipping on the canvas, curved paths and SVG import, components and styles, auto layout, right-to-left text and version history. Expect breaking changes in 0.x releases (the [CHANGELOG](CHANGELOG.md) lists every one), and please don't use it for important work yet. See the [roadmap](docs/ROADMAP.md). Linora is self-hosted only; there is no hosted service.

**Website and docs:** [pathikdevani.github.io/linora](https://pathikdevani.github.io/linora/) · **[Try it in your browser](https://pathikdevani.github.io/linora/demo/)** (no install, no account)

![The Linora editor: 100 generated website pages (16,655 layers) on the canvas, with the performance panel showing 60 fps at 0.3 ms of CPU per frame](docs/assets/screenshot.png)

<sub>The editor on a local stack: the panel's "+100 pages" website mockup (16,655 layers, generated in 48 ms), with the layers panel on the left and the live performance panel on the right. Headless Chrome at 60 Hz on the reference machine below.</sub>

## What it does
- **Canvas.** A WebGL2 renderer that stays smooth with hundreds of thousands of layers. Rectangles, ellipses, polygons, stars, lines, arrows, pencil paths, text and frames; a layers panel with drag and drop, a properties panel, undo and redo.
- **Multiplayer.** Live cursors, selections and edits over a binary WebSocket protocol. The server orders every edit, and each person undoes only their own changes.
- **Persistence.** Projects, files and pages in Postgres; page snapshots in a local directory or any S3-compatible bucket.
- **API.** One public HTTP API under `/v1` ([OpenAPI](docs/api/openapi.json)), used by the web app, scripts and agents alike, with personal access tokens for scripts and agents.
- **MCP.** An [MCP](https://modelcontextprotocol.io) server with 23 tools, so an agent such as Claude Code can read and edit files as a collaborator. People see the agent's cursor and edits live. Setup: [docs/guides/mcp.md](docs/guides/mcp.md).

## Performance
Measured on one reference machine (Apple M4 Pro, 48 GB, Chrome 158 via Playwright, 1600x1000 CSS px at 2x) while other work was running. Methods, raw JSON and caveats are linked in each row; `npm run bench` reproduces the canvas numbers.

| What | Result | How |
|---|---|---|
| Canvas, website scene: 4,000 pages, 662,190 layers, 11.0M GPU instances | 750 fps view, 570 fps transform (headless, vsync off, so this is frame throughput); 111-118 fps headed on a 120 Hz display | [docs/perf/en2.md](docs/perf/en2.md): medians of 5 interleaved runs |
| Canvas, 5,000,000 random shapes | 1,013 fps view, 700 fps transform (headless, vsync off); 116-120 fps headed at 120 Hz | same |
| Client memory, CPU + GPU | 615 MB for the website scene, 606 MB for 5M shapes (0.51x and 0.69x of the [baseline](docs/perf/memory-baseline.md) before the memory work) | [docs/perf/en2.md](docs/perf/en2.md#memory-adr-0024-gate-e2-limit-100x-adr-0506): `performance.measureUserAgentSpecificMemory()` plus the engine's GPU buffer sizes |
| A collaborator's 10,000-property edit arriving | 1.4-3.3 ms of frame time on the website scene; 1.4-4.5 ms on 5M shapes | [docs/perf/en2.md](docs/perf/en2.md#remote-apply-10k-sets-node-toolsbenchremote-applyts): `node tools/bench/remote-apply.ts`, medians of 5 |
| Realtime: 100,000 concurrent clients (21,010 rooms, 5,000 editors) for 20 minutes on one server limited to 8 vCPU | 1.73 GB RSS, 43% CPU, presence p99 90 ms; op broadcast p99 53 ms (the target is 50 ms; the load generator was saturated); 0 acknowledged edits lost when the server was killed, every client back within 24 s | [load-test report](tools/loadtest/results/2026-11-28-0957-100000c-docker-100k-realistic.md): Linux containers on the same machine, generator on separate cores |
| MCP: a 1,000-node tree in one `create_nodes` call | median 10 ms over stdio, 9 ms over HTTP, acknowledgement included | [docs/architecture/mcp.md](docs/architecture/mcp.md#acceptance-wp-f) |

Known gaps against the project's own targets are tracked in the perf docs and the [roadmap](docs/ROADMAP.md).

## Quickstart
Runs every tier in Docker on your machine, built from source. You need:
- **Docker** Engine 25 or newer with the `docker compose` plugin (Docker Desktop 4.27 or newer has both), with at least 4 GB of memory and 5 GB of free disk. On Windows, run everything inside WSL 2 ([Linux and Windows notes](docs/ops/deploy.md#linux-and-windows-wsl-2)).
- **Node 26.4** or newer for the setup scripts, for example `nvm install 26` or an installer from nodejs.org.

```sh
git clone https://github.com/pathikdevani/linora
cd linora
npm ci
npm run prod:env    # writes .env.prod with random secrets (mode 600)
npm run prod:up     # builds the images from the current commit and starts the stack
```

The first `prod:up` builds the images, which takes a few minutes plus downloads; later runs take about 30 s. It ends by printing the URL to open. If port 8080 is already in use, set `LINORA_PROD_PORT` in `.env.prod`, run `npm run prod:up` again, and use that port below.

1. Open http://127.0.0.1:8080, choose **Create an account** and sign up. Create a project and a file, and draw. Open the same file in a second browser to see edits arrive live.
2. Check the stack end to end: `node deploy/smoke.mjs http://127.0.0.1:8080`. Each run signs up a throwaway `smoke-…@example.com` account.
3. Connect an agent: [docs/guides/mcp.md](docs/guides/mcp.md).

Stop with `npm run prod:down` (data is kept) and start again with `npm run prod:up`. A running stack also comes back by itself when Docker restarts. Update with `git pull && npm run prod:up`. To remove the stack with all its data, run `npm run prod:down -- -v --rmi local`. If something fails (a port in use, Docker not running, a TLS-intercepting proxy, low memory), see [Troubleshooting](docs/ops/deploy.md#troubleshooting).

The stack listens on 127.0.0.1 only and uses plain HTTP, and sign-up on it is open to anyone who can reach it. Before you expose it to other devices or the internet, read [docs/ops/deploy.md](docs/ops/deploy.md): TLS, invite-only sign-up, backups and scaling.

## Develop
Each tier runs as its own process with hot reload:

```sh
cp .env.example .env           # then fill in the token key; the file shows how to generate one
npm run db:up && npm run db:migrate
npm run dev:api                # each in its own terminal
npm run dev:realtime
npm run dev:docworker
npm run dev                    # web app on http://localhost:5173
```

Before you open a pull request: `npm run check && npm run build && npm test`. [CONTRIBUTING.md](CONTRIBUTING.md) has the rest, including the benchmark gate for engine and editor changes.

## Architecture
Start with the [architecture overview](docs/architecture/overview.md), then the module docs and decision records (ADRs) indexed in [docs/README.md](docs/README.md).

| Tier | Code | Doc |
|---|---|---|
| Web app, editor and engine | `apps/web`, `packages/editor`, `packages/engine` | [web-app](docs/architecture/web-app.md), [editor](docs/architecture/editor.md), [render engine](docs/architecture/render-engine.md) |
| Document core and sync client | `packages/doc`, `packages/sync-client`, `shared` | [document core](docs/architecture/document-core.md), [sync](docs/architecture/sync.md) |
| Realtime | `apps/realtime` | [realtime](docs/architecture/realtime.md) |
| API | `apps/api` | [api](docs/architecture/api.md), [security](docs/architecture/security.md) |
| Doc workers and compactor | `apps/docworker` | [doc workers](docs/architecture/doc-workers.md), [persistence](docs/architecture/persistence.md) |
| MCP | `apps/mcp` | [mcp](docs/architecture/mcp.md) |
| Deploy | `deploy`, `docker-compose.prod.yml` | [deploy](docs/ops/deploy.md), [build](docs/ops/build.md) |

## Community
- New contributors: start with a [good first issue](https://github.com/pathikdevani/linora/labels/good%20first%20issue).
- [Discussions](https://github.com/pathikdevani/linora/discussions): questions in [Q&A](https://github.com/pathikdevani/linora/discussions/categories/q-a), feature ideas in [Ideas](https://github.com/pathikdevani/linora/discussions/categories/ideas), and show and tell.
- [Contributing](CONTRIBUTING.md): setup, gates, ADRs and the DCO sign-off.
- [Code of conduct](CODE_OF_CONDUCT.md) and [governance](GOVERNANCE.md).
- [Security policy](SECURITY.md): report vulnerabilities privately, never in a public issue.
- [Roadmap](docs/ROADMAP.md) and [changelog](CHANGELOG.md).

## Licence
[Apache-2.0](LICENSE). Copyright 2026 The Linora Authors; see [NOTICE](NOTICE). Third-party software and the bundled Inter font keep their own licences: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Trademarks
The licence grants no rights to the Linora name. Linora is not affiliated with or endorsed by Figma, Inc. or Kaleidos (Penpot). Figma and Penpot are trademarks of their respective owners.
