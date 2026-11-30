# 0022. API-first: one public versioned API, one op pipeline, generated types

Status: Accepted (2026-11-27)

## Context
Everything (browser, MCP, scripts, future integrations) must go through one API that validates every op on the server. There must be no side path into the database or a document.

## Decision
- **One public API, `/v1`:**
  - REST/JSON for auth, sessions, personal access tokens, projects, members, audit, files, pages, snapshot download, HTTP op batches and queries (outline, summary, nodes by id, search by name/type/text/region/ancestor with paging, depth and field selection, changes since seq, render PNG/SVG).
  - The realtime WebSocket for ops + presence.
  - Route table: `shared/src/api.ts`. Realtime frames: `shared/src/messages.ts` + `codec.ts`.
- **Spec format:** OpenAPI 3.1 generated from the route table's JSON Schemas (`tools/gen-openapi.mjs` -> `docs/api/openapi.json`, CI fails if stale). The schemas are built with `shared/src/schema.ts`, which also yields TS types (`Static<>`) and the runtime validator. One source, no hand-kept duplicates. The binary protocol is single-sourced in `codec.ts` + `PROP_INFO`. `tools/gen-wire-spec.mjs` emits a language-neutral description for any future non-TS peer.
- **One op pipeline:** WS frames and `POST /v1/files/:fileId/pages/:pageId/ops` (JSON or `application/vnd.linora.ops` binary) go through the same stages: authenticate, authorize, decode + validate, sequence, journal, broadcast. HTTP batches are converted to binary by the API service and submitted over an internal realtime connection as the calling user, so they hit the same gateway code. Responses carry per-op verdicts with hints; clients roll back rejected optimistic changes.
- **Queries** are answered by doc workers via the API service (ADR 0021); `minSeq` gives read-your-writes after an edit.
- **MCP** is a thin adapter over this API with the agent's PAT. It holds no private access and no document replica (ADR 0012).
- **Versioning:** additive changes only within `/v1`; breaking changes = `/v2` alongside. Realtime: `PROTOCOL_VERSION` + `DOC_RULES_VERSION` in `hello`.

## Alternatives
- GraphQL: flexible reads, but our reads are a few shaped queries and edits are a binary stream; adds a runtime and resolver layer.
- gRPC/protobuf: good codegen, but browsers need grpc-web proxies and we already pin a binary format.
- Hand-written OpenAPI YAML + codegen: two sources (YAML and handler code) drift; generating from TS schemas avoids it.

## Consequences
Every feature ships as an API route or protocol message first; the UI and MCP consume it like any client. The API is documented by construction.
