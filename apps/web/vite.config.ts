import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Workspace packages (@linorahq/shared, @linorahq/doc, ...) resolve through npm workspaces: each exports its
// TypeScript source ("exports": "./src/index.ts"), which Vite compiles like app code (ADR 0001).
// React (ADR 0025) renders the shell and panels; the plugin adds the automatic JSX runtime and Fast Refresh.
export default defineConfig({
  plugins: [react()],
  server: {
    // Dev only: the browser talks to the API same-origin (no CORS); production serves app + API behind
    // one origin. The realtime WebSocket URL comes from POST /v1/realtime/token, so it is not proxied.
    proxy: {
      '/v1': { target: `http://localhost:${process.env.LINORA_API_PORT ?? 8787}` },
    },
  },
});
