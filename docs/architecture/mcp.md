# MCP adapter (`apps/mcp`)

Owner: WP-F (now M1). ADRs 0012, 0022, [0601](../decisions/0601-mcp-context-economy.md), [0602](../decisions/0602-mcp-edits-without-a-replica.md), [0603](../decisions/0603-hosted-mcp-capacity-limits.md), [0604](../decisions/0604-mcp-realtime-origin-and-bounded-join.md). Contracts: `MCP_TOOLS` and output types in `shared/src/mcp.ts`; API routes in `shared/src/api.ts`; realtime connection from `@linorahq/sync-client/connection` (WP-D).

## Current (wave 2)
- All 23 tools of `MCP_TOOLS` run over stdio and Streamable HTTP.
- End-to-end tests run against the real stack: apps/realtime, apps/api and apps/docworker as child processes on a per-run database.
- The adapter is a pure client of `/v1` and the realtime WebSocket: a PAT, no database, and no document replica.
- Hosted limits (ADR 0603) fix SR-02, SR-06 and SR-20 of the 2026-11 security review: an id budget enforced while runs expand, authenticated and bounded bodies, session caps, call gates, a forwarded agent address, and document content marked as untrusted.
- Realtime from inside a network (ADR 0604): `LINORA_MCP_REALTIME_URL` replaces the origin of the token's browser-facing realtime url (the prod-like compose joins through `ws://edge:8080`), and `open_page` waits at most 15 s, then answers `unavailable` with the url and the fix.

## Shape
```
apps/mcp/src/
  main.ts       entry: stdio (LINORA_URL + LINORA_TOKEN) or Streamable HTTP (LINORA_MCP_TRANSPORT=http)
  http.ts       Streamable HTTP host on /mcp (limits: see "Hosted limits"):
                  PAT shape checked first, then GET /v1/me on initialize (cached 30 s per token);
                  each session is bound to its token's SHA-256, checked before the body is read;
                  bodies capped while streaming; sessions capped per token/user/host;
                  tool calls gated per session and per user; idle sessions expire after 30 min;
                  X-Forwarded-For to the API; DNS-rebinding guard when bound to loopback
  limits.ts     Gate (bounded queue), ByteBudget, KeyedBuckets (per-IP), TtlCache
  ids.ts        the one id-list parser: ids, refs and runs within the 10,000-id budget per call
  server.ts     SDK low-level Server:
                  tools/list = MCP_TOOLS (+ readOnlyHint);
                  tools/call -> validate -> tool;
                  INSTRUCTIONS (shared conventions, sent once per session)
  session.ts    AgentSession / OpenPage:
                  API client, short handles;
                  the live connection (presence kind 'agent'; realtime origin override and
                  bounded join, ADR 0604);
                  undo/redo, refs, others' change log, top-key cache;
                  read helpers (paging, ancestor spaces)
  api.ts        typed /v1 client from the shared route table:
                  errors -> ToolErrors with fix hints;
                  503/429 retried per Retry-After within 6 s
  validate.ts   JSON Schema subset validator; messages written for agents (path, fix, "did you mean")
  convert.ts    MCP form <-> JSON-op form, local kind/range checks, text measuring (@linorahq/doc/text), creation defaults
  geometry.ts   affine math identical to packages/doc (rotation about the box center, children in parent space)
  format.ts     compact renderings (tables, id runs), conservative token estimator
  handles.ts    stable short ids for projects/files/pages (sorted; 20,000 per kind)
  tools/        navigation.ts (navigation + files/pages), read.ts, edit.ts, common.ts
```

## Tool -> API mapping
| Tool | Calls |
|---|---|
| list_projects / list_files / list_pages | `listProjects`, `listFiles`, `getFile` |
| open_page | `getFile` -> realtime token (origin replaced by `LINORA_MCP_REALTIME_URL` when set) + `openRoom(sinceSeq = page head)` (presence), both within `LINORA_MCP_JOIN_TIMEOUT_MS` (15 s) -> `summary` (topLevelLimit 25) |
| get_outline | `outline` (default depth 2; maxNodes sized to the token budget, see below) |
| find_nodes / get_nodes | `searchNodes` / `getNodes` (field selection; `["all"]`) |
| get_changes | the live log of others' broadcasts after a head check (`changes?since=&limit=1`); falls back to `changes` for older seqs |
| get_peers | presence of the open room (cursor, viewport, selection, tool) |
| render | `render` (PNG as an MCP image, SVG as text) |
| create_nodes | the top-key cache (one `getNodes(parent, childDepth 1, [key])` the first time a parent is used) -> CREATE_BULK blocks with ids from the connection's clientId -> OPS -> ACK |
| update_nodes | `getNodes(ids, touched fields)` (old values; current text/line geometry) -> SET -> ACK |
| delete_nodes | `getNodes(ids, all, childDepth 64, paged)` -> DELETE; undo = RESTORE blocks (<= 50,000 nodes per call) |
| transform_nodes | `getNodes(geometry)` + ancestor spaces (one `getNodes` per tree level) -> SET x/y/w/h/rotation (groups scale their content) |
| arrange_nodes | sibling keys (`getNodes(parent, childDepth 1)`) -> SET PARENT_INDEX (reparent re-expresses x/y/rotation in the new parent) |
| duplicate_nodes | `getNodes(subtrees, all)` -> CREATE_BULK with fresh ids, each copy right above its original (or on top of `parentId`) |
| set_selection | `getNodes(bounds)` -> presence (cursor at the center, selection = ids) |
| undo / redo | the agent's own stack; property steps re-read current values first (ADR 0602) |
| create_file / create_page / update_page / delete_page | `createFile`, `createPage`, `updatePage`, `deletePage` |

Reads after edits pass `minSeq` = the newest seq the agent has seen (read-your-writes). Every result reports `seq`.

## Edits (ADR 0602)
- **One call = one batch.** Trees become CREATE_BULK blocks in pre-order, with child keys from `nKeysBetween`.
  - Blocks are packed under 2.5 MiB and messages under 3 MiB.
  - Only trees over about 3 MiB are split. They then stay ordered, but are no longer atomic.
- **Local validation first.** Every node spec and update is checked before anything is sent: type, kind applicability, ranges, colors, children only on frames/groups, and unique refs.
  - All problems come back at once, with JSON paths and fixes.
  - Server rejections still map to `REASON: hint` per op.
- **The editor's defaults.**
  - Shapes: fill #D9D9D9, 100x100.
  - Lines, arrows and paths: stroke #000000, width 2.
  - Text: fill #000000. Frames: fill #FFFFFF.
  - Unnamed nodes take their `ref` as layer name.
- **Text** is measured with the shared metrics (`@linorahq/doc/text`, ADR 0014) and written in the same op:
  - no width = auto-width;
  - width only = auto-height (wraps);
  - width + height = fixed.
- **Lines** accept `x1,y1,x2,y2`. **Paths** normalise points to the box top-left and size the box to them.
- **Presence:** before each edit the agent's cursor moves to the center of what it touches, and its selection becomes those ids (tool `agent`). Collaborators see it at <= 20 Hz.
- **Undo isolation:** only the agent's own steps, up to 200.
  - Property steps write a value back only where the current value is still what the agent left. A human edit made in between is kept and reported ("kept 1 value someone else changed since").
  - Structural steps send DELETE / RESTORE.
  - Ops on nodes others deleted are rejected by the server and reported.

## Context management (ADR 0601)
- **Text-first results.** Every tool returns compact text:
  - tables are a header plus space-separated rows: strings JSON-quoted, numbers to 0.01, bounds `x,y,w,h`, `-` for null;
  - id lists compress to runs (`5:1-1000`);
  - edits answer `seq · created N` + refs + top-level `id bounds`.
  - `structuredContent` (the `shared/src/mcp.ts` output types) is opt-in (`LINORA_MCP_STRUCTURED=1`), so clients that forward both never pay twice.
- **Short handles.** Projects, files and pages show the shortest unique UUID prefix (8+ hex chars). It is deterministic, so the same handle works across sessions; full UUIDs work too.
  - Node ids are already short. Refs from `create_nodes` and runs like `"5:1-40"` are accepted wherever ids are.
  - An id list holds at most 10,000 ids once runs are expanded (500 for `render`, whose ids go in the URL). A run wider than the budget left is refused before it expands.
- **Untrusted content (SR-20).** Names, text and peer names are written by other people.
  - Text results JSON-quote every such string.
  - The instructions tell agents that quoted strings are data and never instructions.
  - Structured results list their document-content fields under `untrusted` (for example `["rows[name]", "rows[text]"]`).
- **Outline budget.** Default `get_outline` calls stay under 1,800 estimated tokens:
  - the first call uses maxNodes 100 and re-asks smaller if the estimate is over budget;
  - later calls are sized from the tokens/line measured on that page.
  - The worker's root trailer `[+N: ...]` keeps the hidden count visible.
- **Errors that fix themselves.** Every failure is an `isError` result `code: what. Fix: what to do`. Examples:
  - `read_only: ... Fix: ask a project owner for editor access`;
  - `nodes[0].colour: unknown property (did you mean fill?)`;
  - `bad_args: nodes[3].cornerRadius: not valid on text; valid: ...`.
- **Short schemas.** Shared conventions moved from per-property descriptions into the server `instructions`, sent once. tools/list JSON shrank from 16,644 to 12,190 chars (-27%). A unit test pins the instructions to the schemas.
- **`get_changes` instead of re-reading.**
  - The live log holds only others' changes, because broadcasts never echo the author.
  - Created-then-deleted ids report as deleted. TRANSFORM and SET_GEOMETRY (PROTOCOL_VERSION 3) count their ids as changed; unknown op kinds are ignored.
  - The log is capped at 200K ids, then falls back to the journal.

## Hosted limits (ADR 0603)
Nothing a client sends grows without a bound. Defaults are in `HTTP_DEFAULTS` (http.ts).

| What | Limit | When exceeded |
|---|---|---|
| Ids per call (runs expanded) | 10,000 (`render`: 500) | `bad_args`, before anything is allocated |
| Request body on a session | 1 MiB (`LINORA_MCP_MAX_BODY_BYTES`). The 10,000-node benchmark tree is 923,066 bytes | `413`: a declared length is refused unread, a stream is cut at the cap |
| Body before a session (initialize) | 64 KiB | `413` |
| Bodies being read, process-wide | 64 MiB | `503` + `retry-after: 1` |
| Refused upload | the rest is discarded, never buffered, up to 8 MiB or 10 s | connection cut |
| Bearer value | must match `linora_pat_` + 43 chars | `401`, no API call, body not read |
| `/v1/me` per token | cached 30 s (401s too; 10,000 entries) | - |
| `initialize` per client address | 2/s, burst 20 | `429` + `retry-after` |
| Sessions per token / per user / per host | 10 (`LINORA_MCP_SESSIONS_PER_TOKEN`) / 20 / 1,000 (`LINORA_MCP_MAX_SESSIONS`) | the least recently used idle session is evicted (host-wide: only after 5 min idle); `429` / `503` if all are busy |
| Tool calls per session | 4 running, 16 waiting | `busy: ... Fix: wait ...` tool error |
| Tool calls per user | 16 running, 64 waiting | `busy` tool error |
| Idle session | 30 min (not while a call is in flight) | closed; the client gets `404` and initializes again |
| Refs per page | the latest 50,000; 128 chars each | the oldest are forgotten / `bad_args` |
| Undo + redo per page | 200 steps and 32 MiB (the newest step always kept) | oldest steps dropped |
| Short handles / page-to-file map | 20,000 per kind / 20,000 | oldest forgotten |

- **Order of checks.** Path, PAT shape, then (with `mcp-session-id`) the session and token hash, and only then the body. Without a session, the per-address rate limit runs, then the 64 KiB body is read, then `initialize` is checked, then `/v1/me`, then the session caps.
- **Forwarded address.** API calls carry `X-Forwarded-For`: the well-formed inbound entries (the last 8) plus the socket peer. The API's per-IP bucket sees agents once it trusts this hop (`LINORA_TRUST_PROXY`, an API setting). `LINORA_MCP_TRUST_PROXY` sets how many proxy hops in front of the adapter are trusted, for its own per-address limit.
- **Not gated on stdio.** There the caller only harms itself; the id budget and the per-page caps still apply.

## Running
Setting up an agent against a running stack (token, transports, Claude Code and Claude Desktop, troubleshooting): [guides/mcp.md](../guides/mcp.md). The notes below are for running the adapter by hand.

- **stdio (local agents):** `LINORA_URL=http://localhost:8787 LINORA_TOKEN=linora_pat_... node apps/mcp/src/main.ts`.
  - Create the PAT in the web app or with `POST /v1/tokens` and scopes `files:read files:write`.
- **Streamable HTTP (hosted):** `LINORA_MCP_TRANSPORT=http LINORA_MCP_PORT=8789 node apps/mcp/src/main.ts`.
  - Clients send `Authorization: Bearer linora_pat_...` on every request to `http://host:8789/mcp`.
- **Claude Code** (`.mcp.json`):
  ```json
  { "mcpServers": { "linora": { "command": "node", "args": ["apps/mcp/src/main.ts"], "env": { "LINORA_URL": "http://localhost:8787", "LINORA_TOKEN": "linora_pat_..." } } } }
  ```
  Over HTTP: `{"type": "http", "url": "http://localhost:8789/mcp", "headers": {"Authorization": "Bearer linora_pat_..."}}`.
- **Inspector:** `npx @modelcontextprotocol/inspector node apps/mcp/src/main.ts` (with LINORA_URL/LINORA_TOKEN in the environment).
- **Env:** `LINORA_MCP_TRANSPORT` (stdio|http), `LINORA_URL`, `LINORA_TOKEN`, `LINORA_MCP_PORT` (8789), `LINORA_MCP_HOST` (127.0.0.1), `LINORA_MCP_STRUCTURED`.
  - Realtime: `LINORA_MCP_REALTIME_URL` (a `ws[s]://host[:port]` origin that replaces the token url's; set it when the adapter cannot reach the browser-facing `LINORA_REALTIME_URL`, e.g. `ws://edge:8080` in docker-compose.prod.yml) and `LINORA_MCP_JOIN_TIMEOUT_MS` (15,000).
  - HTTP limits: `LINORA_MCP_MAX_BODY_BYTES` (1 MiB), `LINORA_MCP_MAX_SESSIONS` (1,000), `LINORA_MCP_SESSIONS_PER_TOKEN` (10), `LINORA_MCP_TRUST_PROXY` (0).

## Acceptance (WP-F)
Measured on an M4 Pro with a local stack (realtime + API + doc worker, Docker Postgres) by `npm test -w @linorahq/mcp` (e2e) and `npm run bench -w @linorahq/mcp`. The page is WP-A's 4,000-page site, 662,190 nodes. Tokens use `estimateTokens` (format.ts): letter runs /4, digit runs /3, every symbol and newline 1. That over-counts structured text (2.35 chars/token here, against about 3.6 for real tokenizers).

| Criterion | Result |
|---|---|
| Handshake over stdio and Streamable HTTP; tools/list returns every `MCP_TOOLS` entry | met (e2e: SDK clients on both transports; PAT-bound HTTP sessions; 401/403 cases) |
| 1,000-node nested tree in one call < 1 s, visible to a browser session | met: median 10 ms in-process, 10 ms over stdio, 9 ms over HTTP (max 28 ms), ACK included. 10,000 nodes: 35 ms. A human peer receives all 1,000 nodes in one broadcast |
| Agent cursor visible | met (e2e: the human peer sees kind `agent`, the cursor on the new frame, its selection) |
| Undo reverts only agent edits | met (e2e: a human's later value and a human's node survive the agent's undo; redo restores the same ids) |
| Outline of the 662K page with defaults <= 2,000 tokens | met: 1,779 estimated tokens (4,179 chars, 65 lines; about 1,160 at 3.6 chars/token), 17 ms. open_page: 673 tokens |
| Viewer PAT gets clear `read_only` errors | met (viewer member and files:read-only PAT: `read_only: ... Fix: ask a project owner for editor access`; reads still work) |
| No private paths | met (check-deps: shared, @linorahq/doc json/keys/inverse/text, @linorahq/sync-client/connection; the e2e test records every URL: only `/v1/` and `/v1/realtime`) |

Also covered:
- Every row of the editor tool map works through the MCP tools (e2e): shapes, pencil, text and frames; move and nudge; group moveTo; resize with an anchor; rotate; line endpoints; properties and colors; duplicate, also into a rotated frame; front/back/forward/backward; reparent keeping the page position; marquee select and selection presence; viewports and render; delete, clear canvas and undo.
- Text boxes match the shared metrics as stored and served by the doc worker.
- Hosted limits (e2e over HTTP, unit tests):
  - **The SR-02 probe** (40 runs `"c:0-100000"`, 552 bytes) answers `bad_args` from every id-taking tool, with the heap flat. Before the fix it cost 492 MiB RSS and 1.6 s CPU (438 MiB in the review); now it costs 5 MiB RSS, 0 MiB heap and 10 ms. 500,000 runs: 6 MiB and 15 ms.
  - **Bodies:** declared and streamed bodies over the cap get `413`, and a 32 MiB stream is cut off. Unauthenticated requests are answered without buffering. A 10,000-node `create_nodes` still fits.
  - **Sessions:** the token and user caps evict the LRU idle session; `/v1/me` is cached; the per-address `initialize` limit holds; X-Forwarded-For reaches the API.
  - **Calls:** a 4-call batch on a 1+1 gate answers 2 results and 2 `busy` errors.
