import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin, type UserConfig } from 'vite';

// Workspace packages (@linorahq/shared, @linorahq/doc, ...) resolve through npm workspaces: each exports its
// TypeScript source ("exports": "./src/index.ts"), which Vite compiles like app code (ADR 0001).
// React (ADR 0025) renders the shell and panels; the plugin adds the automatic JSX runtime and Fast Refresh.
const app: UserConfig = {
  plugins: [react()],
  server: {
    // Dev only: the browser talks to the API same-origin (no CORS); production serves app + API behind
    // one origin. The realtime WebSocket URL comes from POST /v1/realtime/token, so it is not proxied.
    proxy: {
      '/v1': { target: `http://localhost:${process.env.LINORA_API_PORT ?? 8787}` },
    },
  },
};

/** Ships the demo's page (demo.html) as index.html, so the folder's URL serves it. */
function demoIndex(): Plugin {
  return {
    name: 'linora-demo-index',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const page = bundle['demo.html'];
      if (!page || page.type !== 'asset') return;
      delete bundle['demo.html'];
      this.emitFile({ type: 'asset', fileName: 'index.html', source: page.source });
    },
  };
}

// The in-browser demo (ADR 0404, web-app.md "In-browser demo"): `vite build --mode demo` builds demo.html
// alone (the editor on local in-memory pages: no API, realtime or account screens) into dist-demo/. The base
// is relative, so the static files work under any path, such as https://pathikdevani.github.io/linora/demo/.
// In development, `npm run dev` serves it at /demo.html.
const demo: UserConfig = {
  plugins: [react(), demoIndex()],
  base: './',
  build: {
    outDir: 'dist-demo',
    emptyOutDir: true,
    rolldownOptions: { input: 'demo.html' },
    // One chunk on purpose: the demo opens straight into the editor, so there is nothing to load lazily and
    // nothing to preload (the modulepreload polyfill, which fetches preload links, is left out).
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 700,
  },
};

export default defineConfig(({ mode }) => (mode === 'demo' ? demo : app));
