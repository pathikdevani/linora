# 0012. MCP: thin adapter over the public API, acting as a live collaborator

Status: Accepted (2026-11-27, revised for ADR 0022)

## Decision
- **Process:** `apps/mcp`, official `@modelcontextprotocol/sdk` low-level `Server` with the JSON Schemas in `shared/src/mcp.ts`. Transports: stdio (local agents; `LINORA_URL` + `LINORA_TOKEN` env) and Streamable HTTP (hosted; `Authorization: Bearer <PAT>` per request).
- **No private paths:** every tool is implemented with public API calls using the agent's PAT. Reads go to the query endpoints (doc workers: outline, summary, nodes, search, changes, render); edits go over the realtime WebSocket (or `POST .../ops`), through the same validated pipeline as the browser. The MCP keeps no document replica, so it stays light and horizontally scalable.
- **Live collaborator:** one realtime connection per open file with `kind: 'agent'` presence. Humans see the agent's cursor move to what it edits and its selection highlight. Edit tools wait for the ACK and return server verdicts with fix hints, plus `seq`. Follow-up reads pass `minSeq` (read-your-writes).
- **Tools:** navigation (list_projects/files/pages, open_page), reading (get_outline, find_nodes, get_nodes, get_changes, get_peers, render), editing (create_nodes with nested trees, update_nodes, delete_nodes, transform_nodes, arrange_nodes, duplicate_nodes, set_selection, undo, redo), files/pages (create_file, create_page, update_page, delete_page). Mapping to editor features: [../architecture/editor.md](../architecture/editor.md#tool-and-command-map).
- **Building ops without a replica:** the adapter reads what it needs first (sibling keys via `fields: ['key']`, current geometry for transforms, full subtrees before deletes) and uses packages/doc pure helpers (fractional keys, JSON <-> op conversion, inverse building) for create positions and its own undo stack.
- **Context management:** compact defaults (id, type, name, page bounds), opt-in `fields`, depth- and budget-limited text outlines that summarise collapsed subtrees by type, paging cursors, `get_changes(sinceSeq)` instead of re-reading, `returnIds: 'refs'` for big creates, render with a small default size.
- **Speed:** one tool call = one batch (up to 10,000 nodes, CREATE_BULK); queries hit doc workers' in-memory pages.

## Alternatives
A replica per agent session (fast local reads, but tens of MB per big page per session and slow opens); MCP inside the server (couples deployables, violates API-only); headless Chrome rendering (heavy).
