// SR-08 (ADR 0704): PNG rasterization runs in a child process with hard caps. A render past its deadline is
// SIGKILLed, a render past the RSS cap exits by itself, the next render respawns a fresh child, and the child
// never sees the worker's secrets.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bundledFonts } from '../src/queries/render.ts';
import { RasterError, Rasterizer, rasterChildEnv } from '../src/queries/rasterizer.ts';

const small = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#36c"/><text x="4" y="20" font-size="14">Hi</text></svg>';
/** Many blurred full-canvas layers at 2048 px: expensive for resvg. */
const heavy = `<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="2048"><defs><filter id="b"><feGaussianBlur stdDeviation="60"/></filter></defs>${Array.from({ length: 300 }, (_, i) => `<circle cx="${(i * 37) % 2048}" cy="${(i * 91) % 2048}" r="900" fill="#${(i * 4099).toString(16).padStart(6, '0').slice(0, 6)}" opacity="0.3" filter="url(#b)"/>`).join('')}</svg>`;

test('rasterizer: renders PNGs in a child; deadline kills it; the next render respawns', async () => {
  const r = new Rasterizer({ rssLimitBytes: 512 * 1024 * 1024, heapMb: 256, idleMs: 60_000 });
  try {
    const png = await r.render(small, 64, bundledFonts(), 10_000);
    assert.deepEqual([...png.png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(png.width, 64);
    assert.equal(r.spawns, 1);
    const t0 = performance.now();
    await assert.rejects(r.render(heavy, 2048, bundledFonts(), 50), (e: unknown) => e instanceof RasterError && e.kind === 'timeout');
    assert.ok(performance.now() - t0 < 1000, 'answered at the deadline, not when resvg finished');
    assert.equal(r.kills, 1);
    assert.equal(r.running, false, 'the stuck child is gone');
    const again = await r.render(small, 32, bundledFonts(), 10_000);
    assert.equal(again.width, 32);
    assert.equal(r.spawns, 2, 'a fresh child');
  } finally {
    r.stop();
  }
});

test('rasterizer: the child exits when its RSS passes the cap; it runs without the worker environment', async () => {
  // a cap below a bare Node process: the child's watchdog exits on its first check
  const r = new Rasterizer({ rssLimitBytes: 8 * 1024 * 1024, heapMb: 64, idleMs: 60_000 });
  try {
    await assert.rejects(r.render(heavy, 2048, bundledFonts(), 10_000), (e: unknown) => e instanceof RasterError && (e.kind === 'memory' || e.kind === 'crash'));
    assert.equal(r.kills, 1);
  } finally {
    r.stop();
  }
  const env = rasterChildEnv(1234);
  assert.deepEqual(Object.keys(env).sort(), ['LINORA_RASTER_RSS_LIMIT', 'NODE_ENV']);
  assert.ok(!('DATABASE_URL' in env) && !('LINORA_TOKEN_KEYS' in env));
});
