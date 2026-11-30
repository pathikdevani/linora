# Roadmap

Linora is alpha. This page shows where it is heading, not dates or promises; priorities move with what users and contributors need. To discuss an item or pick one up, open an issue or a discussion first ([CONTRIBUTING.md](../CONTRIBUTING.md)). Decisions land as ADRs in [decisions/](decisions/).

## Now: a solid 0.x
- **End-to-end confidence.** An automated test with two browsers and an MCP agent on one page; the smoke test also downloads a compacted snapshot; the one timing-sensitive realtime test made deterministic.
- **Sync.** In the convergence simulation, 6 of 200 seeds still see a few spurious server rejections. They roll back cleanly, but a valid edit can briefly revert. Find the prediction mismatch in `packages/sync-client`.
- **Web app polish.** Show the "access removed" notice before the editor closes; reconnect a background tab at once on `visibilitychange` and `online` (today it can take ~25 s).
- **Agent presence.** Close an MCP session's room as soon as its client goes away, so no stale "(agent)" collaborator lingers for up to 30 minutes.
- **Hardening.** A differential fuzz of the binary parsers (`scanBatch`, `readOps`); per-account quotas for self-hosters who open sign-up.

## Accounts and auth
- Sign-in with OIDC (Google, SSO).
- Email verification, password reset and email invites, with a pluggable mailer (console or Mailpit in development).

## Version history
- List and restore page versions: API, doc workers and web UI.

## Canvas and document model
Gaps found by drawing a complete app screen through the MCP. They matter to people and agents alike.
- **Images:** image fills on rectangles, ellipses and frames, stored in the blob store, plus an MCP tool to upload them.
- **Gradients:** linear, radial and conic paints in the document model, the canvas renderer and the server-side SVG/PNG renders.
- **Frame clipping on the live canvas** ([ADR 0507](decisions/0507-frame-clipping.md)). `render` already clips, so today what an agent checks can differ from what people see.
- **Vector paths:** closed and filled paths, curves (SVG path data with C, Q, A and Z), fill rules, and SVG import.
- **Right-to-left and complex scripts:** a fallback font (for example Noto Sans Arabic) in the shared metrics and both renderers, with shaping and bidi.
- **Components and instances**, and shared colour and text styles.
- **Text and effects:** Inter's full weight range (today 400 and 700), letter spacing, truncation with an ellipsis, per-corner radius, drop shadows and blur.

## Auto layout
- A new layout module in the slot [ADR 0017](decisions/0017-layout-module-slot.md) reserves: auto-layout frames and constraints.

## MCP v2
- Atomic creates for very large trees, and multi-part creates beyond the 1 MiB request cap.
- Tools for projects (create and rename, with a `projects:admin` token), text, frames and bulk transforms.
- `update_nodes` with one patch for many ids and id runs; inserting at the bottom of a parent in `create_nodes`.
- A size bound on SVG `render` results; `get_outline` counts hidden children once.
- Tool descriptions that mark document content as untrusted data; MCP tests that fail instead of skipping when a child process fails in strict mode.

## Performance and scale
- **Realtime:** cheaper fan-out for 1,000-viewer rooms and per in-view editor, to bring op broadcast p99 under 50 ms at 100k connections (53 ms in the [latest run](../tools/loadtest/results/2026-11-28-0957-100000c-docker-100k-realistic.md)); acceptance runs with the load generator on separate hosts.
- **Canvas:** the 3.6 ms worst-zoom GPU budget on a quiet machine (4.09 ms measured under load); 10,000 scattered remote edits on 5M shapes within 4 ms (3.9-4.5 ms today); automatic hole compaction ([perf results](perf/en2.md)).
- **Renders:** a faster text raster path, so large text-heavy PNG renders stop hitting the 5 s limit.

## Self-hosting
- Upgrade notes with every release.
- Published container images (multi-arch, signed, with an SBOM). Today images are built locally from source; publishing them is a later decision.
