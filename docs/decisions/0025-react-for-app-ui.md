# 0025. React for app UI; engine and canvas outside React

Status: Accepted (2026-11-27, user decision). Supersedes [0016](0016-web-ui-without-framework.md).

## Context
The app UI is growing: login, projects, files, members, tokens, pages, layers tree, properties, and soon comments, components and prototyping. Hand-written DOM (ADR 0016) costs a lot of boilerplate for forms and lists. The canvas must keep its frame budget: 4,000 pages / 5M shapes at ~120 fps, and drags never wait on UI.

## Decision
- React 19 (latest stable) renders the shell (`apps/web/src/shell`) and the editor panels (`apps/web/src/panels`), pinned exactly in `apps/web` only.
- **Hard performance rules:**
  1. The canvas and engine never render through React. React mounts the stage element once; the engine keeps its own rAF loop.
  2. No document or scene data in React state or context. Panels read through an external store from `packages/editor` with selectors (`useSyncExternalStore`, notifications coalesced to at most once per frame).
  3. Non-urgent panel updates use `startTransition`; a drag never waits on React.
  4. Long lists (layers) are virtualized: only visible rows exist.
  5. `window.editor` stays set (tools/bench).
  6. `packages/{engine,editor,doc,sync-client}` never import React (tools/check-deps).
- Gate: the interleaved `npm run bench` passes, including with the properties and layers panels open during drags. The memory gate is unchanged.

## Alternatives
- Vanilla TS (0016): no runtime, but UI volume makes it slow to build and review.
- Preact (~4 KB): compatible API, but the ecosystem targets React 19 (concurrent features, `useSyncExternalStore` semantics), and the size difference is irrelevant next to a WebGL engine.
- Solid: fine-grained and fast, but a smaller ecosystem and team familiarity; React's rules above already keep it off the hot path.

## Consequences
One UI runtime (~60 KB gzip) on the canvas page, loaded alongside the editor chunk. The editor exposes a framework-free state API (subscribe/getSnapshot, index-based layer access, selection, selected-node props, tool, zoom, perf). The shell's sync and presence code stays framework-free in `packages/sync-client`; React components subscribe to sessions the same way.

## Amendment (2026-11-27, WP-D): implementation notes
The decision is unchanged; details are in [0402](0402-react-shell-and-panel-bindings.md).
- Pinned in `apps/web`: react 19.3.1, react-dom 19.3.1, @types/react 19.3.0, @types/react-dom 19.3.0, @vitejs/plugin-react 6.3.0 (dev, Fast Refresh). No component library.
- Rule 1: React renders the stage element only; `mountEditor` creates and removes the canvases, so React never owns engine DOM.
- Rule 3: store-driven panel bodies use `useDeferredValue` (transition priority) behind a no-op synchronous `useSyncExternalStore` render; tool, zoom and HUD text render directly.
- Measured cost at 662K layers: 849 fibers / 86 KB of React objects; +1.6 MB JS heap for React, shell and panels over the editor-only bench harness after GC (+4.9 MB in the memory gate's unminified snapshot); client total within noise of the harness. Account screens chunk 84 KB gzip (React included).
