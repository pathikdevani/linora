# 0604. MCP joins pages through a configurable realtime origin, and open_page waits at most 15 s

Status: Accepted (2026-11-29). Refines [0012](0012-mcp-design.md) and [0603](0603-hosted-mcp-capacity-limits.md). Found by an MCP field test on 2026-11-29, in which an agent drew one screen through the hosted MCP.

## Context
On the prod-like stack (docker-compose.prod.yml), `open_page` never answered. Claude Code gave up after 329 s and again after 300 s, on two different files. Every page tool then answered `no_page`, so nothing could be drawn. The user's first Atlas file had been left empty, most likely for the same reason.
- The adapter joins a page over the realtime WebSocket at the `url` that `POST /v1/realtime/token` returns. That url is the API's `LINORA_REALTIME_URL`, which is browser-facing: `ws://127.0.0.1:8080`.
- Inside the `mcp` container, 127.0.0.1:8080 is the container itself. A check with the container's node gave `ECONNREFUSED` for 127.0.0.1:8080 and `200` for `edge:8080`.
- `RealtimeConnection.connect()` retries with backoff (1 s to 30 s) and never rejects on a refused socket. That is the right behaviour for a browser tab, but `open_page` had no deadline, so the agent waited until its client gave up. The connection then kept retrying in the background.
- `deploy/smoke.mjs` only sent MCP `initialize`, so the smoke test passed with a broken adapter.

## Decision
- **Realtime origin override (adapter side).**
  - `LINORA_MCP_REALTIME_URL` is a `ws[s]://host[:port]` origin. It replaces the scheme, host and port of the token's url, and the path and query are kept (`withRealtimeOrigin`, apps/mcp/src/session.ts).
  - It is validated at start-up: a ws/wss origin only, with no path, query or credentials.
  - Unset (stdio, dev, tests), the token url is used as before.
- **docker-compose.prod.yml sets `LINORA_MCP_REALTIME_URL: ws://edge:8080`.**
  - The adapter joins through the edge like every browser, so the edge's per-file consistent hashing (`hash $arg_file`) still picks the realtime instance.
  - Realtime keeps reading the client address from X-Forwarded-For of a trusted proxy (`LINORA_TRUSTED_PROXIES` = the edge subnet).
- **Bounded join.**
  - `open_page` waits at most `LINORA_MCP_JOIN_TIMEOUT_MS` (default 15,000 ms) for the connection and the room join together.
  - When the wait runs out, the adapter closes that connection (which stops the retries), keeps no page open, and answers `unavailable`. The message names the url it tried, without the query, and the connection state. The fix hint tells the operator about `LINORA_MCP_REALTIME_URL`.
  - A join that connects but gets no room answer says so separately.
- **The smoke test joins a page.** After `initialize`, `deploy/smoke.mjs` calls `open_page` on its smoke page, then `create_nodes` and `get_nodes`, over Streamable HTTP through the edge. A broken realtime path now fails the smoke test within 15 s.

## Alternatives considered
- **The API returns an internal url for server-side clients.** The API cannot tell where a caller runs. It would need a second url field (a contract change) or a per-token flag, and the knowledge of the network sits with whoever deploys the adapter.
- **Connect straight to `realtime:8788`.** This bypasses the edge's per-file routing. With more than one realtime instance, a page could be joined on the wrong instance.
- **Map 127.0.0.1:8080 inside the container** (host networking, a sidecar proxy). This breaks the network isolation in docker-compose.prod.yml and is specific to one machine.
- **Make `RealtimeConnection.connect()` reject after N failures.** This would change the browser, which should keep retrying through network blips. The deadline belongs to the caller that has a time budget (a tool call).

## Consequences
- `open_page` either answers within about 15 s or explains what to fix. It can no longer hold a call slot (ADR 0603 gates) for minutes.
- **Per-IP limits.** Every hosted agent's socket reaches realtime from the adapter's address, and the default cap is `LINORA_REALTIME_MAX_CONN_PER_IP` 2,000 per address.
  - That is fine for one machine.
  - A shared hosted adapter with more agents needs realtime to treat the adapter as a trusted proxy and the adapter to forward the agent's address on the WebSocket, the way it already does for API calls. That is a follow-up.
- Edits after the join keep their current behaviour. An op batch waits for its ACK and is rejected when the room closes; this deadline does not cover it.
- Tests:
  - unit tests cover the url rewrite (including the port of an origin with no port), the config validation, and the bounded join against a connection that never welcomes, checking that the retry loop is stopped;
  - an e2e test points the token url at a refused port: `open_page` fails in about 1.5 s with the url in the message, and the same session joins, writes and reads once `realtimeUrl` is set.
