# Web app (`apps/web`)

Owner: ED1 in wave 3 (WP-D before): shell, wiring, panels. ADRs [0025](../decisions/0025-react-for-app-ui.md) (React for app UI, engine outside React; supersedes 0016), [0402](../decisions/0402-react-shell-and-panel-bindings.md) (React bindings), 0006 (pages), 0022 (API), [0401](../decisions/0401-sync-client-rebase-and-settlement.md) (sync client).

## Current (React 19, wave 2)
```
apps/web/
  index.html               #root only; React renders #shell (account screens) or #app (editor)
  vite.config.ts           @vitejs/plugin-react; dev/preview proxy /v1 -> API (:8787), so the browser is same-origin
  src/main.ts              boot: probe GET /v1/me, then createRoot(#root).render(App)
  src/shell/
    api.ts                 typed /v1 client from shared/api.ts; CSRF double-submit; 401 -> login
    router.ts              #/login, #/signup, #/ (projects), #/p/:projectId (files), #/f/:fileId/:pageId?, #/tokens, #/demo
    appState.ts            HttpApi instance, signed-in user store, app-level notice (notify)
    store.ts, useStore.ts  ValueStore (framework-free) + useStore(store, select, equal) on useSyncExternalStore
    App.tsx                route switch; the editor route is a lazy chunk; error boundaries per route; ShellNotice
    AuthView, ProjectsView, FilesView (+ members), TokensView, ui.tsx     account screens
    EditorRoute.tsx        lazy chunk: offline demo (createLocalSession) or live file (FileController)
    EditorFrame.tsx        editor layout; stage element mounted once; host created/disposed in one layout effect
    fileController.ts      framework-free: sync client, page sessions, page switch + viewport restore,
                           file/page API actions, status pill (2 Hz), avatars (<= 1 recompute per frame)
    EditorChrome.tsx       file head (rename, status), pages panel (add/rename/reorder/delete), avatars (+N, follow)
  src/panels/              Toolbar, Zoom, Layers (virtualized tree), Properties, Perf (+ HUD), StageOverlay (toast, empty hint)
  src/style/               editor.css (editor chrome), shell.css (account screens, file chrome)
```
- **Backend switch, no rewrite:** if `/v1/me` answers like the API (200 or 401 JSON), the app runs against the server; otherwise (static build, perf bench, no backend) every route opens the offline canvas on `createLocalSession` with all panels. `#/demo` always opens it.
- **Editor route:** `EditorFrame` renders the stage and creates its host in a layout effect. Live file: `FileController.start(stage)` -> `getFile` -> `createSyncClient({docs: docFactory, getRealtimeToken})` -> `openPage` -> `mountEditor({stage, session})`. Page switch: save the viewport, open the next session, `setSession`, restore that page's viewport, close the previous session; the hash follows with `replaceState`. `file_event` refreshes pages and name; `file_deleted` returns to the project, `access_revoked` to the projects list; `role_changed` reconnects with the new role ("view only" in the pill); `version_mismatch` shows "Reload".
- **Engine boundary (ADR 0025 rule 1):** React owns `<main id="stage">` and the overlays in it (HUD, toolbar, toast, empty hint); `mountEditor` creates and removes the canvases and runs its own rAF loop. `window.editor` is set by `mountEditor` for tools/bench.
- **Panels (rules 2-4):** each panel gets the `Editor` handle and reads `editor.store` (tool, view, ui, selection, layers, perf) through `useStore` selectors; stores notify at most once per frame. Properties, layer rows and perf stats render through `useDeferredValue` (transition priority); the selection snapshot is not recomputed while dragging. The layers tree reads `LayerTree` by index for the visible rows only (28 px rows, slot-keyed, scaled scrolling past 8M px): expand/collapse, rename (double-click), hide/lock, click / cmd-click / shift-click range, reveal on canvas click.
- **Presence:** the editor sends cursor, viewport, selection, drag and tool presence and draws remote cursors and selections on its overlay canvas. It hides cursors outside the viewport grown by `PRESENCE_VIEW_MARGIN`, which the server stops relaying (ADR 0203).
- **Following:** the shell shows avatars (5 + "+N"). Clicking one follows that peer continuously ([ADR 0403](../decisions/0403-web-notices-follow-reconnect.md)):
  - the controller sends presence `{follow: clientId}`, so the server relays the followee's cursor and viewport every tick;
  - the camera tracks the peer's viewport, at most once per frame;
  - the avatar gets a ring;
  - following stops on a manual pan or zoom (`usercamera`), Escape, a second click, the peer leaving, or a page switch, and the controller sends `{follow: null}`.
- **Panels (wave 3):**
  - The toolbar adds Frame (F) and Text (T).
  - Properties adds a Text section (weight, size, line height with Auto, alignment, sizing; the segmented buttons keep focus, so an open text edit stays open) and a Frame section (size presets, clip content).
  - With the frame tool active and nothing selected, Properties lists phone, tablet and desktop presets that add a screen.
  - The layers tree marks top-level frames as screens and supports drag and drop: reorder, reparent into frames and groups, multi-select (`LayerTree.drop`, [ADR 0521](../decisions/0521-frames-as-screens.md)). It stays virtualized, since only the row under the pointer is computed.
- **Leaving a file:** file deletion and access removal raise an app-level notice (`notify`, rendered by `ShellNotice` above every route), so the message stays visible after the editor route unmounts.
- **Reconnect:** a background tab's reconnect timer is throttled by Chrome (~25 s seen). The controller retries at once on `online` and when the tab becomes visible (`visibilitychange`), through `RemoteSyncClient.retryNow()` (DC2), which skips the backoff.
- **CSRF:** the X-CSRF-Token response header (signup, login, `GET /v1/me`) is preferred. The cookie fallback reads `__Host-linora_csrf` (production) or `linora_csrf` (development, and a plain-HTTP LAN origin of the prod-like stack, ADR 0905), per SR-23. Nothing in the app needs a secure context (WebGL2, no `crypto.subtle`, clipboard API, workers or service workers), so it also runs on `http://<lan-ip>` (ADR 0905).
- **CSP:** the app runs under a strict policy without `'unsafe-inline'` or `'unsafe-eval'`. There are no inline scripts or style attributes; styles are CSS files, and React and the editor set styles through the CSSOM. The required policy is in ADR 0403.
- **Status pill:** session state (connecting / loading / syncing / live / offline · N unsaved / disconnected), "Saving…" while batches are unacked, "view only" for viewers.

## How it protects the baseline
- Nothing in React runs inside the render loop; React renders only on store changes (at most once per frame) and user input. During a canvas drag no panel slice changes except the zoom label on wheel zoom.
- No document data in React state: the layers list holds about 30 rows of primitives; properties hold one selection snapshot.
- Measured at 662K layers (M4 Pro): 849 fibers / 86 KB of React objects; JS heap +1.6 MB over the editor-only harness after GC (+4.9 MB in the memory gate's unminified heap snapshot), client total unchanged within noise; layers tree ~29 DOM rows with all 655,717 rows expanded, scrolling at display rate.
- The editor chunk is not loaded on account screens (account chunk 84 KB gzip incl. React).

## Acceptance (WP-D) and status
- Shell flows against the local stack (API :8787, realtime :8788): two-browser E2E passed on 2026-11-27. Signup, login and logout, projects, files, invite, role change (live downgrade to view-only) and removal (live eviction); two users editing one file both ways, with byte-identical replicas, cursors, selections, avatars and follow; pages add, rename, reorder and switch, seen live by the other user; undo/redo across clients; an offline edit with "N unsaved" that syncs on reconnect; tokens create (secret shown once), work as a bearer, then return 401 after revoke.
- Perf gates (M4 Pro, 2026-11-28). Drag with panels open (`node tools/bench/run.ts --gate --app web --scenario drag-ui --scenes website`, React app vs the vanilla app at edf98eb, 682K layers): 99.2 vs 94.1 fps, CPU 0.68 vs 3.26 ms/frame, worst-zoom GPU -1.8%: passed. `npm run bench` (harness, interleaved vs 44fbb70): all rows within the gate. Memory (`npm run bench -- --memory`): harness 0.512x / 0.691x of the baseline (website / shapes); the full web app (`--app web`) 0.502x / 0.700x, with 59K JS objects and a 9.2 MB heap vs 4.3 MB for the harness (unminified build).
