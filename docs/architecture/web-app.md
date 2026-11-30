# Web app (`apps/web`)

Owner: ED1 in wave 3 (WP-D before): shell, wiring, panels. ADRs [0025](../decisions/0025-react-for-app-ui.md) (React for app UI, engine outside React; supersedes 0016), [0402](../decisions/0402-react-shell-and-panel-bindings.md) (React bindings), 0006 (pages), 0022 (API), [0401](../decisions/0401-sync-client-rebase-and-settlement.md) (sync client), [0404](../decisions/0404-in-browser-demo.md) (in-browser demo).

## Current (React 19, wave 2)
```
apps/web/
  index.html               #root only; React renders #shell (account screens) or #app (editor)
  demo.html                the in-browser demo's page (shipped as dist-demo/index.html, ADR 0404)
  vite.config.ts           @vitejs/plugin-react; dev/preview proxy /v1 -> API (:8787), so the browser is same-origin;
                           --mode demo builds demo.html alone into dist-demo/ (relative base, one chunk)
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
    EditorChrome.tsx       file head (rename, status), pages panel (add/rename/reorder/delete, over PagesHost), avatars (+N, follow)
  src/panels/              Toolbar, Zoom, Layers (virtualized tree), Properties, Perf (+ HUD), StageOverlay (toast, empty hint)
  src/demo/                in-browser demo (ADR 0404): main.tsx (entry), DemoApp.tsx (banner + EditorFrame),
                           demoFile.ts (local pages, one createLocalSession each), scene.ts (sample frames), demo.css
  src/style/               editor.css (editor chrome), shell.css (account screens, file chrome)
```
- **Backend switch, no rewrite:** if `/v1/me` answers like the API (200 or 401 JSON), the app runs against the server; otherwise (static build, perf bench, no backend) every route opens the offline canvas on `createLocalSession` with all panels. `#/demo` always opens it. The public in-browser demo is a separate entry (below), not this mode.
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

## In-browser demo (ADR 0404)
The demo at https://pathikdevani.github.io/linora/demo/ is the editor on local in-memory pages, built as static files.
- **Build:** `npm run build:demo` runs `vite build --mode demo` and writes `apps/web/dist-demo/`, with `demo.html` shipped as `index.html`.
  - The base is relative (`./`), so the files work under `/linora/demo/` or any other path; the font loads through `new URL(..., import.meta.url)`.
  - The script is one chunk with no modulepreload polyfill.
  - The Pages workflow copies `dist-demo` into `_site/demo/`. In development, `npm run dev` serves it at `/demo.html`.
- **No server:** the entry (`src/demo/main.tsx`) never imports the API client, `FileController`, the router or the account, token and file screens. The sync client's network code is tree-shaken. `@linorahq/shared` is marked `"sideEffects": false`, so its `/v1` route table and the MCP schemas drop out. The demo makes no `/v1`, WebSocket or third-party request and needs no SharedArrayBuffer or COOP/COEP.
- **Pages:** `DemoFile` (`src/demo/demoFile.ts`) stands in for `FileController`.
  - Each page is a `createLocalSession(createDoc(id))`, the same offline `DocSession` the tests and the bench use. Pages switch with `setSession`, keeping a camera per page.
  - It implements `EditorHost` and `PagesHost`, so `EditorFrame`, the panels and `PagesPanel` are reused unchanged (add, rename, reorder, delete).
  - Hidden pages stay open, and nothing is saved.
- **Screen:**
  - A slim dark banner: "Demo: runs entirely in your browser; nothing is saved", links to the repo and the docs, and "Load a 100-page website" / "Load 1M shapes". Each button opens a new page, runs the perf panel's generator there, and toasts the time until the frame with the GPU upload.
  - The perf panel sits in the right panel, visible by default. The left panel shows the head "Linora demo · Local only", the pages and the layers.
  - The first page, "Welcome", holds three sample frames (`src/demo/scene.ts`): 58 layers, one non-undoable commit. The camera opens on the Welcome frame.
  - Below 760 px wide the side panels are hidden.
- **Checks:** `test/demo-build.test.ts` (build rules, no-network scan, 200 KB gzip budget) and `test/demo.test.ts` (scene, pages) run in `npm test`. `node tools/demo/check.ts` is the browser check in headless Chrome behind a plain static server under `/linora/demo/`. It records every request and socket, checks the boot, then clicks both buttons; `--perf` compares it with the full app.
- **Measured** (2026-11-30, M4 Pro, headless Chrome 1600x1000 at DPR 2, medians of 7 interleaved runs, demo vs the full app's offline canvas):
  - first interactive frame: 143 vs 401 ms;
  - 1M shapes generated and drawn: 687 vs 681 ms;
  - 4,000-page website (662,190 layers): 1,681 vs 1,661 ms. The 1% is the open Welcome page; with it deleted, 1,637 vs 1,639 ms.
  - pan/zoom with 1M shapes: 60 fps at 0.19 vs 0.20 ms of CPU per frame.
  - Bundle: 177.5 KB gzip of script plus 4.0 KB of CSS and the two woff2 fonts, 6 requests per load.

## How it protects the baseline
- Nothing in React runs inside the render loop; React renders only on store changes (at most once per frame) and user input. During a canvas drag no panel slice changes except the zoom label on wheel zoom.
- No document data in React state: the layers list holds about 30 rows of primitives; properties hold one selection snapshot.
- Measured at 662K layers (M4 Pro): 849 fibers / 86 KB of React objects; JS heap +1.6 MB over the editor-only harness after GC (+4.9 MB in the memory gate's unminified heap snapshot), client total unchanged within noise; layers tree ~29 DOM rows with all 655,717 rows expanded, scrolling at display rate.
- The editor chunk is not loaded on account screens (account chunk 79.6 KB gzip incl. React since ADR 0404 moved the editor-only shared modules into the editor chunk; 84 KB before).

## Acceptance (WP-D) and status
- Shell flows against the local stack (API :8787, realtime :8788): two-browser E2E passed on 2026-11-27. Signup, login and logout, projects, files, invite, role change (live downgrade to view-only) and removal (live eviction); two users editing one file both ways, with byte-identical replicas, cursors, selections, avatars and follow; pages add, rename, reorder and switch, seen live by the other user; undo/redo across clients; an offline edit with "N unsaved" that syncs on reconnect; tokens create (secret shown once), work as a bearer, then return 401 after revoke.
- Perf gates (M4 Pro, 2026-11-28). Drag with panels open (`node tools/bench/run.ts --gate --app web --scenario drag-ui --scenes website`, React app vs the vanilla app at edf98eb, 682K layers): 99.2 vs 94.1 fps, CPU 0.68 vs 3.26 ms/frame, worst-zoom GPU -1.8%: passed. `npm run bench` (harness, interleaved vs 44fbb70): all rows within the gate. Memory (`npm run bench -- --memory`): harness 0.512x / 0.691x of the baseline (website / shapes); the full web app (`--app web`) 0.502x / 0.700x, with 59K JS objects and a 9.2 MB heap vs 4.3 MB for the harness (unminified build).
