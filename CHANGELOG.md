# Changelog

All notable changes to Linora are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html): one version for the whole monorepo. While the version is 0.x, a minor release may break things; every break is listed under **Changed** or **Removed** with upgrade notes.

Contracts keep their own counters as well: `PROTOCOL_VERSION` (realtime wire format), `DOC_RULES_VERSION` (document rules), the additive-only `/v1` API, and forward-only database migrations.

## [Unreleased]

### Security
- API, doc worker and MCP input validation: a body or query key named after an `Object.prototype` member (`__proto__`, `constructor`, `toString`, …) is now rejected as an unknown field (400) instead of passing validation; query strings become own data properties only. From the CodeQL triage ([docs/security/review-2026-11.md](docs/security/review-2026-11.md#codeql-triage-2026-12-01)).
- Configured URLs, the S3 endpoint path and `LINORA_S3_PREFIX` are trimmed with a linear scan instead of a backtracking regex.
- `cross-spawn` 7.0.6 -> 7.1.2 (GHSA-ghv9-86vm-4v8m, command injection on Windows when spawning batch files), a transitive dependency of the MCP SDK. Only the SDK's stdio client loads it, which Linora uses in the MCP end-to-end test and bench, not in a server.
- `npm run prod:env` creates `.env.prod` and its backup exclusively (never over a file that appeared meanwhile) and replaces it atomically with `--force`.

### Fixed
- Deleting a very large selection no longer freezes the editor: deleting 2M shapes took 30 s and now takes about 1.6 s. Undoing a large delete is linear: it was quadratic when other layers sat below the deleted ones (7.6 s for 100,000 shapes, about an hour for 2M) and takes about 1.2 s for 2M. A DELETE's undo is now a few RESTORE blocks per parent instead of one per deleted layer ([ADR 0107](docs/decisions/0107-delete-inverse-restore-blocks-per-parent.md)).
- Marquee selection over millions of shapes stays responsive (2M shapes, 120-move drag: 14.5 s to 3.3 s; median move 36 ms to 10 ms; long tasks 12.9 s to 56 ms). A move re-derives only the chunks the rectangle's change reached ([ADR 0508](docs/decisions/0508-incremental-marquee-query.md)), a selection change re-flags only the shapes that join or leave it, and owner and flag passes write single-instance nodes directly.
- `npm ci` works with npm 12 (Node 26.13 and later), which refuses dependencies fetched from a URL by default: a project `.npmrc` allows the ones this repository's own package.json files declare (`uWebSockets.js`), and the Docker build copies it.
- `npm run prod:up` stops before building when another program holds the edge port (instead of failing at the end with Docker's "port is already allocated"), says when Docker or git is missing (it printed "exited with null"), prints the URL to open, and removes its temporary export when a deploy fails.
- `npm run prod:up` refuses a Node older than 26.4 with a clear message. On an older Node, `npm run prod:env` can exit without writing `.env.prod`, and prod-up then only said to run it.

### Changed
- The bench cache moved from the shared temp directory to `${XDG_CACHE_HOME:-~/.cache}/linora-bench`; `--cache-dir` still overrides it. The bench extracts ref trees without a shell.

## [0.1.0] - 2026-11-30
The first public release.

### Added
- WebGL2 canvas: rectangles, ellipses, polygons, stars, lines, arrows, pencil paths, text (edited in place) and frames with device presets; layers panel with drag and drop; properties panel; per-user undo and redo.
- Realtime multiplayer: live cursors, selections and edits over a binary WebSocket protocol, with server-side sequencing and validation, presence interest management and overload control.
- Projects, files and pages with members and roles, stored in Postgres 18; page snapshots in a local directory or an S3-compatible bucket; background compaction.
- Public HTTP API under `/v1` with an OpenAPI description (`docs/api/openapi.json`), sessions, personal access tokens and rate limits.
- MCP server (`apps/mcp`) with 23 tools over stdio and Streamable HTTP, so AI agents can read and edit files as live collaborators ([setup guide](docs/guides/mcp.md)).
- Doc workers for queries and PNG/SVG renders.
- Container images for every tier, a prod-like Docker Compose stack (`npm run prod:env`, `npm run prod:up`), a smoke test, and deploy notes for any container platform.
- An in-browser demo, https://pathikdevani.github.io/linora/demo/: the editor on local in-memory pages with no server, account or install, where one click loads 1M shapes or a 100-page website (`npm run build:demo`, static files).
- Benchmarks (`npm run bench`) and a realtime load generator (`tools/loadtest`), with published results in `docs/perf` and `tools/loadtest/results`.
- Apache-2.0 licence, DCO sign-off, and the community files: contributing guide, code of conduct, security policy, governance, issue and pull request templates.

[Unreleased]: https://github.com/pathikdevani/linora/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/pathikdevani/linora/releases/tag/v0.1.0
