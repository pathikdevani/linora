# Linora docs

Start with the [architecture overview](architecture/overview.md), then the [roadmap](ROADMAP.md). Contracts live in `shared/src/` (typechecked, tested) and `db/migrations/0001_init.sql`. The project's front page is the [README](../README.md). These docs are also the project website, https://pathikdevani.github.io/linora/ ([index.md](index.md) is its landing page), built from this folder by `.github/workflows/pages.yml`.

## Guides
- [guides/mcp.md](guides/mcp.md): connect an AI agent (Claude Code, Claude Desktop, other MCP clients) to a running Linora
- [ROADMAP.md](ROADMAP.md): where Linora is heading

## Architecture (current -> target, one doc per module)
- [overview.md](architecture/overview.md): tiers, modules, flows, memory budgets
- [document-core.md](architecture/document-core.md): `packages/doc` (doc model, rules, ScanBatch, StructIndex, formats)
- [render-engine.md](architecture/render-engine.md): `packages/engine`
- [editor.md](architecture/editor.md): `packages/editor`, tool/command map
- [sync.md](architecture/sync.md): `packages/sync-client`, protocol behaviour, conflicts
- [realtime.md](architecture/realtime.md): `apps/realtime` (gateway + room owners)
- [api.md](architecture/api.md): public `/v1` API and `apps/api`
- [doc-workers.md](architecture/doc-workers.md): `apps/docworker` (queries, render, compaction)
- [persistence.md](architecture/persistence.md): Postgres + blob store
- [mcp.md](architecture/mcp.md): `apps/mcp`
- [web-app.md](architecture/web-app.md): `apps/web` shell and panels
- [security.md](architecture/security.md): controls and threat model
- [testing.md](architecture/testing.md): test layers, perf and load gates

## Decisions (ADRs)
| # | Decision | Status |
|---|---|---|
| [0001](decisions/0001-monorepo-layout.md) | Monorepo: apps/ + packages/ + shared/ (npm workspaces) | Accepted (production build step amended by 0902) |
| [0002](decisions/0002-layering-and-dependency-rules.md) | Layering and dependency rules | Accepted |
| [0003](decisions/0003-headless-document-core-soa.md) | Headless doc core in typed arrays | Superseded by 0024 (layout/memory) |
| [0004](decisions/0004-node-ids-and-property-model.md) | Node ids, prop ids, parent-relative coordinates | Accepted |
| [0005](decisions/0005-sync-server-authoritative-lww.md) | Sync v1 with in-memory server docs | Superseded by 0019 |
| [0006](decisions/0006-pages-as-sync-units.md) | Pages are the unit of sync, storage, loading | Accepted |
| [0007](decisions/0007-wire-format-binary.md) | Binary wire format, batching, presence | Accepted (presence rules refined by 0203) |
| [0008](decisions/0008-undo-own-transactions.md) | Undo own transactions via inverse ops | Accepted |
| [0009](decisions/0009-server-stack.md) | Server stack | Superseded by 0020, 0021 |
| [0010](decisions/0010-persistence-snapshots-journal.md) | Snapshots + structure + journal, out-of-process compaction | Accepted |
| [0011](decisions/0011-authentication-and-authorization.md) | Authentication and authorization | Accepted (names updated by 0028) |
| [0012](decisions/0012-mcp-design.md) | MCP as thin adapter over the API | Accepted |
| [0013](decisions/0013-engine-derives-from-doc.md) | Engine is a derived cache of the doc | Superseded by 0024 (phasing/memory) |
| [0014](decisions/0014-bundled-font-shared-metrics.md) | Bundled font, shared metrics | Accepted |
| [0015](decisions/0015-testing-and-perf-gates.md) | Testing, perf and load gates | Accepted |
| [0016](decisions/0016-web-ui-without-framework.md) | Vanilla TS UI | Superseded by 0025 |
| [0017](decisions/0017-layout-module-slot.md) | Future layout module (layout-feature branch is reference only) | Accepted |
| [0018](decisions/0018-dev-environment.md) | Dev environment: Docker Postgres | Accepted |
| [0019](decisions/0019-authoritative-sequencer-structural-index.md) | Authoritative sequencer + 14 B/node structural index | Accepted |
| [0020](decisions/0020-realtime-runtime-and-capacity.md) | Realtime: Node + uWS.js threads; 100k capacity | Accepted |
| [0021](decisions/0021-service-topology.md) | Service topology | Accepted |
| [0022](decisions/0022-api-first.md) | API-first, one op pipeline, generated types | Accepted |
| [0023](decisions/0023-security-model.md) | Security model | Accepted |
| [0024](decisions/0024-single-copy-client-memory.md) | Single-copy client memory: doc columns are the render source | Accepted |
| [0025](decisions/0025-react-for-app-ui.md) | React for app UI; engine and canvas stay outside React | Accepted |
| [0026](decisions/0026-product-name-linora.md) | Product name: Linora; public repo github.com/pathikdevani/linora; website on GitHub Pages, no custom domain; the rename runs in steps | Accepted (public repo and website added by amendment; rename finished by 0028) |
| [0027](decisions/0027-license-apache-2-0-and-dco.md) | Licence Apache-2.0 and DCO sign-off, no CLA; no paid or hosted offering for now | Accepted |
| [0028](decisions/0028-internal-names-without-shims-and-migration-baseline-reset.md) | Internal names use linora with no compatibility code; migrations 0001-0005 reset once before 0.1.0 | Accepted |
| [0101](decisions/0101-restore-op-and-tombstones.md) | RESTORE op and tombstones (undo of another client's delete) | Accepted (DELETE's inverse superseded by 0107) |
| [0102](decisions/0102-doc-core-storage-details.md) | Document core storage details | Accepted |
| [0103](decisions/0103-bulk-transform-and-geometry-ops.md) | Bulk geometry ops: TRANSFORM (relative translate) and SET_GEOMETRY | Accepted |
| [0104](decisions/0104-run-length-id-map.md) | Run-length id map (memory E2, doc part) | Accepted |
| [0105](decisions/0105-bounded-queries.md) | Bounded queries: linear-time name regex, find/toSvg budgets, XML-safe text | Accepted |
| [0106](decisions/0106-paint-views-follow-table-growth.md) | NodeColumns paint views follow intern-table growth (fixes empty shapes after reload) | Accepted |
| [0107](decisions/0107-delete-inverse-restore-blocks-per-parent.md) | DELETE inverse: RESTORE blocks per parent, in sibling order (fast delete and undo of millions of nodes) | Accepted |
| [0201](decisions/0201-realtime-threads-rings-backpressure.md) | Realtime threads, rings, connection and send-buffer limits | Accepted |
| [0202](decisions/0202-dedupe-retry-floor-ordering.md) | Dedupe, retry floor and ordering guarantees | Accepted |
| [0203](decisions/0203-presence-interest-management.md) | Presence interest management: per-recipient frames, viewport filtering, follow, idle suppression | Accepted |
| [0204](decisions/0204-overload-control.md) | Overload control: bounded backlogs, shed order, gateway-held retry floors with a probe, server-driven backoff | Accepted |
| [0205](decisions/0205-owner-memory-read-lanes-drain.md) | Owner memory and reads (byte logs, read lanes, batched lookups); drain over shared memory; access re-check | Accepted |
| [0301](decisions/0301-api-request-pipeline-and-caches.md) | API request pipeline and caches | Accepted |
| [0302](decisions/0302-browser-csrf-and-pat-restrictions.md) | Browser CSRF and PAT restrictions | Accepted (names updated by 0028) |
| [0303](decisions/0303-http-op-forwarding-writer-connections.md) | HTTP op forwarding over writer connections | Accepted |
| [0304](decisions/0304-docworker-query-proxy.md) | Doc-worker query proxy | Accepted |
| [0305](decisions/0305-empty-page-snapshot-at-creation.md) | Empty page snapshot written at page creation | Accepted |
| [0306](decisions/0306-global-rate-limits-local-buckets-periodic-sync.md) | Global rate limits: local buckets with periodic Postgres sync | Accepted |
| [0307](decisions/0307-list-and-revoke-own-sessions.md) | List and revoke own sessions | Accepted |
| [0308](decisions/0308-s3-compatible-blob-store-no-sdk.md) | S3-compatible blob store without an SDK (SigV4 on node:crypto) | Accepted |
| [0309](decisions/0309-strict-test-mode-require-db.md) | Strict test mode: LINORA_REQUIRE_DB=1 turns environment skips into failures | Accepted |
| [0310](decisions/0310-per-purpose-token-keys-and-tier-db-roles.md) | Per-purpose token keys and least-privilege DB roles per tier (SR-07) | Accepted (names updated by 0028) |
| [0311](decisions/0311-snapshot-downloads-revalidate.md) | Snapshot downloads revalidate (no-cache + ETag); the prod-like stack runs a large compactor | Accepted |
| [0312](decisions/0312-compact-after-deletes.md) | Compact soon after deletes: `tail_deletes` and a delete rule for large snapshots | Accepted |
| [0401](decisions/0401-sync-client-rebase-and-settlement.md) | Sync client rebase and settlement | Accepted |
| [0402](decisions/0402-react-shell-and-panel-bindings.md) | React shell and panel bindings (engine DOM outside React, selector hook, deferred panels, framework-free FileController) | Accepted |
| [0403](decisions/0403-web-notices-follow-reconnect.md) | Web shell: app-level notices, continuous follow, reconnect triggers, CSRF cookie names, CSP | Accepted |
| [0404](decisions/0404-in-browser-demo.md) | In-browser demo: a separate static Vite entry (`npm run build:demo`, relative base) on local in-memory pages (`createLocalSession` per page), no API, realtime or account code; `@linorahq/shared` marked side-effect free; served at https://pathikdevani.github.io/linora/demo/ | Accepted |
| [0410](decisions/0410-sync-settlement-retire-and-stale-verdicts.md) | Sync settlement: rebase on removed ops, retire older batches, stale dedupe verdicts | Accepted |
| [0501](decisions/0501-remote-drag-preview-slots.md) | Remote drag preview slots in a separate shader variant | Accepted |
| [0502](decisions/0502-engine-derives-from-doc.md) | The engine as a derived cache of the doc: paint-order positions, holes and tail layout | Accepted |
| [0503](decisions/0503-deferred-budgeted-derivation.md) | Deferred, budgeted chunk derivation (visible first, idle for the rest, widened bounds) | Accepted |
| [0504](decisions/0504-chunk-insertion.md) | Chunk insertion instead of tail layouts (creates, moves, growth) | Accepted |
| [0505](decisions/0505-transform-gpu-bake.md) | TRANSFORM baked on the GPU (transform feedback) | Accepted |
| [0506](decisions/0506-e2-engine-memory.md) | E2 engine memory: f32 chunk metadata, smaller scratch | Accepted |
| [0507](decisions/0507-frame-clipping.md) | Frame clipping by instance ranges and scissor (ED1 request; deferred) | Proposed |
| [0508](decisions/0508-incremental-marquee-query.md) | Incremental marquee query: re-derive only the chunks the rect's change reached | Accepted |
| [0520](decisions/0520-in-place-text-editing.md) | In-place text editing: hidden textarea, doc-side layout, one gesture per edit | Accepted |
| [0521](decisions/0521-frames-as-screens.md) | Frames as screens: draw and drop into frames, labels, presets, layers drag and drop | Accepted |
| [0601](decisions/0601-mcp-context-economy.md) | MCP context economy: text-first results, short handles, budgeted outlines | Accepted |
| [0602](decisions/0602-mcp-edits-without-a-replica.md) | MCP edits without a replica: top-key cache, value-checked undo, live change log | Accepted |
| [0603](decisions/0603-hosted-mcp-capacity-limits.md) | Hosted MCP capacity limits: id budget, body caps, session and call caps (SR-02, SR-06) | Accepted |
| [0604](decisions/0604-mcp-realtime-origin-and-bounded-join.md) | MCP joins pages through a configurable realtime origin (ws://edge:8080 in the prod-like stack); open_page waits at most 15 s | Accepted |
| [0701](decisions/0701-docworker-freshness-and-memory.md) | Doc workers: live follow with journal fallback, byte-accounted LRU | Accepted |
| [0702](decisions/0702-query-semantics-and-guards.md) | Query semantics and guards in doc workers | Accepted |
| [0703](decisions/0703-compaction-claims-tail-counters-retention.md) | Compaction claims, tail counters, write order and retention | Accepted |
| [0704](decisions/0704-query-budgets-and-wall-clock-guard.md) | Query budgets, wall-clock guard and search admission (SR-01) | Accepted |
| [0705](decisions/0705-tail-counters-commute-signed-cas-quiet-reconcile.md) | Tail counters: signed deltas, CAS saves, quiet reconcile | Accepted |
| [0706](decisions/0706-large-page-docworker-pool.md) | Large-page doc-worker pool | Accepted |
| [0801](decisions/0801-load-generator-and-load-model.md) | Load generator: raw-socket workers, ADR 0020 load model, payload timestamps | Accepted |
| [0802](decisions/0802-single-host-linux-containers-shared-netns.md) | Load-test topology: Linux containers in one netns; acceptance on separate hosts | Accepted |
| [0803](decisions/0803-realistic-load-profile.md) | Realistic load profile for the 100k target; ADR 0020 mix kept as a stress profile | Accepted |
| [0901](decisions/0901-s3-compatible-dev-store.md) | S3-compatible dev/CI store: Versity S3 Gateway (MinIO images gone) | Accepted |
| [0902](decisions/0902-servers-run-compiled-js.md) | Production servers run compiled JS (tsc emit to dist/, --no-strip-types) | Accepted |
| [0903](decisions/0903-container-images-and-prod-compose.md) | Container images (one Dockerfile, distroless, non-root) and the prod-like compose | Accepted |
| [0904](decisions/0904-ci-github-actions.md) | CI on GitHub Actions: check, strict tests, images + smoke, audit; manual bench | Accepted |
| [0905](decisions/0905-lan-mode-prod-like-stack.md) | LAN mode for the prod-like stack (`LINORA_PROD_LAN_HOSTS`): realtime URL from the caller's allowed origin, non-Secure cookies only on listed plain-HTTP LAN hosts, edge forwards Host and replaces X-Forwarded-For | Accepted |
| [0906](decisions/0906-safe-defaults-and-least-privilege-for-self-hosters.md) | Safe defaults and least privilege for self-hosters: production refuses the published dev secrets (`LINORA_ALLOW_DEV_SECRETS=1` for tests), realtime gets only its keyrings, only the compactors write blobs, loopback metrics on edge-facing tiers, `prod:env --force` refuses while volumes exist | Accepted |
| [0907](decisions/0907-dependency-licence-gate.md) | Dependency licence gate: `tools/check-licenses.mjs` over the lockfile allows MIT, ISC, BSD, 0BSD, Apache-2.0, MPL-2.0 and Unlicense, and fails copyleft, proprietary, missing or unknown licences (`npm run check`, CI) | Accepted |

## Process
- [ops/deploy.md](ops/deploy.md) and [ops/build.md](ops/build.md): deploying, images, compiled-JS footprint; [LAN mode](ops/deploy.md#lan-mode-other-devices-on-the-same-network) opens the local stack to other devices on the same Wi-Fi
- [CONTRIBUTING.md](../CONTRIBUTING.md): setup, gates, code rules, contracts, how architecture changes and ADRs are recorded, and the DCO sign-off
- [AGENTS.md](../AGENTS.md): rules for AI coding agents working in the repo
- [GOVERNANCE.md](../GOVERNANCE.md): who decides what, and how to become a maintainer
- [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md): how we treat each other
- [SECURITY.md](../SECURITY.md): reporting a vulnerability privately; supported versions
- [CHANGELOG.md](../CHANGELOG.md): changes per release, with upgrade notes
- [LICENSE](../LICENSE) (Apache-2.0), [NOTICE](../NOTICE) and [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md): the licence and the dependencies' notices
