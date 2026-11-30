# 0404. In-browser demo: a separate static entry on local in-memory pages

Status: Accepted (2026-11-30). Builds on [0402](0402-react-shell-and-panel-bindings.md) (React shell, framework-free controllers) and the website decision in [0026](0026-product-name-linora.md).

## Context
The launch needs a "try it in your browser" page: one click, no install, and people feel the speed. The maintainer's requirements:
- local only: no login, no saving, no server calls;
- a button that loads 1M shapes;
- static files only, at https://pathikdevani.github.io/linora/demo/. GitHub Pages cannot run the API, realtime or Postgres, and cannot set custom headers, so no COOP/COEP and no SharedArrayBuffer.

The app already had an offline mode: without an API, every route opened the editor on `createLocalSession`. That mode is not enough for a public demo:
- it probes `GET /v1/me` first, a request to a server that does not exist;
- it ships the account screens, the API client and the realtime client;
- it uses absolute asset URLs (base `/`), which break under `/linora/demo/`;
- it opens on an empty canvas with no pages.

## Decision
1. **A separate Vite entry, not a runtime flag.** `apps/web/demo.html` and `src/demo/main.tsx` are built by `vite build --mode demo` (`npm run build:demo`) into `apps/web/dist-demo/`. The page ships as `index.html`.
   - The entry never imports the API client, `FileController`, the router or the account, token and file screens. The bundler drops the sync client's network code (`RemoteSyncClient`, `RealtimeConnection`) because nothing references it.
   - The production build (`vite build`, `index.html`) keeps its config and entry, and no code path in the app changed.
2. **Relative base (`./`).** Scripts, styles and the bundled font load from paths relative to the page: the font through `new URL(..., import.meta.url)`, the rest from `./assets/`. The same files work at `/linora/demo/`, on a fork's Pages site and from any local static server. The build is one chunk (the demo opens straight into the editor, so nothing loads lazily) and has no modulepreload polyfill.
3. **Local session per page.** `DemoFile` (`src/demo/demoFile.ts`) stands in for `FileController`. It keeps pages in memory, each on its own `createLocalSession(createDoc(id))` (the existing `DocSession` implementation the tests and the bench already use), and swaps them with `setSession`, keeping a camera per page.
   - It implements the shell's `EditorHost` and the new `PagesHost` interface, so the existing `EditorFrame`, the panels and `PagesPanel` render it unchanged. `PagesHost` is a type-only change in `EditorChrome.tsx`, and `FileController` satisfies it.
   - Hidden pages stay open, so their content survives page switches. Closing the tab discards everything.
4. **Demo UI.**
   - A slim banner: "Demo: runs entirely in your browser; nothing is saved", links to the repo and the docs, and two buttons, "Load a 100-page website" and "Load 1M shapes". Each button opens a new page and runs the perf panel's generator on it (`addSite(100)`, `addStress(1_000_000, 'mixed')`). A toast reports the time up to the frame that carries the GPU upload.
   - The perf panel stays where it is in the right panel, visible by default, with the stats, the generators and the benchmarks.
   - The first page, "Welcome", holds a sample scene of three frames (58 real layers, ASCII text measured like the text tool, committed as one non-undoable batch). The camera opens on the Welcome frame.
   - Below 760 px wide the side panels are hidden, leaving the canvas, the toolbar and the stats HUD.
5. **`"sideEffects": false` on `@linorahq/shared`.** The contracts package has no import-time side effects, only declarations. The flag lets the bundler drop shared modules that a build does not use. The demo loses the `/v1` route table and request schemas (`api.ts`) and the MCP tool schemas (`mcp.ts`).
6. **Checks.**
   - `apps/web/test/demo-build.test.ts` (`npm test`) builds the demo into a temp folder and asserts:
     - `index.html` with relative asset URLs only, all present;
     - no `/v1`, WebSocket, EventSource, XHR, beacon, `fetch` call, worker, service worker or SharedArrayBuffer in the bundle;
     - no absolute URLs beyond XML namespaces, React's error page and the banner's two links;
     - the production React build, and a 200 KB gzip budget for the script.
   - `apps/web/test/demo.test.ts` tests the scene and the page actions.
   - `tools/demo/check.ts` is the browser check: headless Chrome against a plain static server under `/linora/demo/` (no custom headers). It records every request and socket, and with `--perf` measures the demo against the full app.
7. **Pages.** `.github/workflows/pages.yml` runs `npm ci` and `npm run build:demo`, and copies `apps/web/dist-demo` into `_site/demo/`. The workflow's pinning and permission rules are unchanged; setup-node gains npm caching, as in `ci.yml`.

## Alternatives
- **The app's offline mode with a build flag** (`VITE_DEMO=1` skipping the probe). It would still ship the account screens and the API client behind dead branches, keep an absolute base, and make every change to the shell a demo concern too.
- **Absolute base `/linora/demo/`.** It works only at that one path, so a fork, a renamed repo or a local check under another path breaks. The relative base has no downside here: the page has no client-side routes.
- **A `LocalHub` or a fake server in the browser.** It would add a sequencer and a second replica per page for no user-visible gain. There are no peers.
- **One page with the loads stacked on the sample scene.** "Fit all" would shrink the sample frames to dots next to 1M shapes, and the result would be hard to read. A page per load keeps the Welcome page intact and shows that pages work.
- **A demo-only bundler plugin that marks shared as side-effect free.** The production build would stay byte-identical, but the package metadata would hide a fact about shared that every bundle benefits from.

## Consequences
- Production app: the behaviour is unchanged. Its build output changed only through decision 5:
  - `mcp.ts` (8.7 KB minified, never used by the web app) is gone;
  - the editor-only shared modules (ids, props, ops, messages, codec) moved from the account-screens chunk to the lazy editor chunk;
  - account chunk 85.5 to 79.6 KB gzip, editor chunk 109.4 to 113.4 KB gzip; total 194.9 to 193.0 KB.
- Demo bundle (0.1.0): 177.5 KB gzip of script, 4.0 KB of CSS, 0.4 KB of HTML and two 111-115 KB woff2 fonts. One load is 6 requests, all under `/linora/demo/`, with no sockets.
- Measured on an M4 Pro, headless Chrome 1600x1000 at DPR 2, medians of 7 interleaved runs, demo vs the full app's offline canvas:
  - first interactive frame: 143 vs 401 ms. The demo needs no API probe and no lazy chunk.
  - 1M shapes generated and drawn: 687 vs 681 ms.
  - 4,000-page website: 1,681 vs 1,661 ms. This 1% gap is the open Welcome page: with it deleted, the times were 1,637 vs 1,639 ms.
  - pan/zoom with 1M shapes: 60 fps (vsync) at 0.19 vs 0.20 ms of CPU per frame.
- The banner path, which clicks "Load 1M shapes", reports 0.66-0.70 s.
- The demo has no persistence by design. The banner and the head of the left panel say so.
- In development, `npm run dev` serves the demo at `/demo.html`.
