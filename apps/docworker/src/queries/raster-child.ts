// Rasterizer child process (SR-08, ADR 0704): renders one SVG to PNG with resvg, isolated from the doc worker.
// The parent (rasterizer.ts) forks it with an empty environment (no DATABASE_URL, no token keys), so a bug in
// resvg's SVG parser cannot reach credentials or other tenants' cached pages. Hard caps: the parent SIGKILLs
// it on timeout; it kills itself when its RSS passes LINORA_RASTER_RSS_LIMIT (native resvg memory is not covered
// by V8's heap limit). resvg renders on libuv's pool here, so the RSS watchdog keeps running during a render.

import { renderAsync } from '@resvg/resvg-js';

interface Job {
  id: number;
  svg: string;
  width: number;
  fonts: string[];
}

const RSS_LIMIT = Number(process.env.LINORA_RASTER_RSS_LIMIT) || 512 * 1024 * 1024;

// SIGKILL, not process.exit(): exit() waits for the in-flight resvg task on the threadpool (seconds).
// The parent treats a SIGKILL it did not send as "over the memory cap" (like the OS OOM killer).
setInterval(() => {
  if (process.memoryUsage.rss() > RSS_LIMIT) process.kill(process.pid, 'SIGKILL');
}, 50).unref();

process.on('message', (m: Job) => {
  void (async () => {
    try {
      const img = await renderAsync(m.svg, {
        fitTo: { mode: 'width', value: m.width },
        font: { loadSystemFonts: false, fontFiles: m.fonts, defaultFontFamily: 'Inter', sansSerifFamily: 'Inter' },
        logLevel: 'off',
      });
      const png = img.asPng();
      process.send!({ id: m.id, ok: true, png, width: img.width, height: img.height });
    } catch (err) {
      process.send!({ id: m.id, ok: false, error: String((err as Error)?.message ?? err).slice(0, 500) });
    }
  })();
});
process.on('disconnect', () => process.exit(0));
