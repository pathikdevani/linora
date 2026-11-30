# 0021. Service topology: realtime, API, doc workers, compactor, Postgres

Status: Accepted (2026-11-27). Supersedes the process layout of [0009](0009-server-stack.md).

## Context
The realtime tier must never materialize full documents (ADR 0019), yet queries, MCP outlines, PNG render and compaction need them. Hand editing, 100k sockets and heavy reads must not compete for the same memory or event loop.

## Decision
| Tier | Package | Runtime | State | Scales by |
|---|---|---|---|---|
| Edge LB | (infra) | managed LB / HAProxy | none | - | 
| Realtime gateway + room owners | `apps/realtime` | Node 26 + uWS.js, threads (ADR 0020) | sockets, rooms, structural indexes, rings | file-id hash across instances |
| API service | `apps/api` | Node 26 `node:http` | none (DB + small caches) | stateless replicas |
| Doc workers | `apps/docworker` | Node 26 processes | LRU of materialized pages, hard memory cap | page-id hash across workers |
| Compactor | `apps/docworker --mode=compactor` | separate processes, one job at a time | one page while compacting | job queue |
| Postgres | - | managed or self-hosted | relational + journal + snapshot metadata | vertical, read replica |
| Blob store | S3-compatible or local disk | - | immutable snapshot + structure files | - |
| MCP | `apps/mcp` | Node 26, stdio or Streamable HTTP | per agent session only | stateless replicas |

**How they talk**
- Browser/agents -> API service: HTTPS JSON (`/v1/...`, OpenAPI). Snapshots: binary, streamed from the blob store.
- Browser/agents -> realtime: WSS binary (`/v1/realtime?file=`), LB-routed by file id.
- API service -> realtime: HTTP op batches are forwarded over an internal WebSocket using the same protocol, with an internal realtime token minted for the calling user (same pipeline, same validation, ADR 0022).
- API service -> doc workers: internal HTTP, consistent hash of pageId (cache locality), `minSeq` for read-your-writes.
- Doc workers -> realtime: internal subscriber (service token, read-only) to follow live batches; cold start from blob store + journal tail.
- Compactor -> Postgres/blob store: claims jobs with `FOR UPDATE SKIP LOCKED`, streams snapshot + journal, writes the new snapshot + structure section, exits or frees memory.
- Revocations/role changes: API service `NOTIFY linora_auth`; realtime main threads `LISTEN` and close or downgrade affected sockets.
- No tier writes another tier's tables: realtime writes `page_ops` and `files.next_client_id`; compactor writes snapshots; API writes everything relational.

## Alternatives
- One monolith process: simplest, but reads and compaction would stall sockets and blow the memory budget.
- Doc state in Redis: still materializes whole documents, adds a network hop per read.

## Consequences
Single-box dev runs all tiers as separate `npm run dev:*` processes against Docker Postgres and a local blob directory. Production adds tiers independently.
