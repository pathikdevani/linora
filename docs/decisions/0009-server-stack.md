# 0009. Server stack

Status: **Superseded** by [0020](0020-realtime-runtime-and-capacity.md) (realtime runtime) and [0021](0021-service-topology.md) (tiers), 2026-11-27.

Kept from this ADR (still valid for the API service, doc workers, compactor and MCP):
- Node 26 running TypeScript natively (type stripping), no build step for server code.
- `postgres` (postgres.js) driver: zero dependencies, pipelining, COPY support, tagged-template parameterized SQL.
- Plain SQL migrations in `db/migrations/NNNN_name.sql` with a ~60-line runner (`schema_migrations` table).
- `crypto.argon2` for passwords, `node:zlib` gzip for snapshots, `node:test` for tests.
- API service HTTP: `node:http` + small router (stateless JSON; not the hot path).

Changed: the WebSocket server is uWebSockets.js in a threaded realtime process (not `ws`), and compaction runs in separate compactor processes (not worker_threads inside the WS process).
