// render: toSvg (packages/doc) -> PNG via @resvg/resvg-js in a child process (rasterizer.ts), bounded by maxSize
// (longest side), packages/doc's SVG output cap and time budget, one render (SVG or PNG) at a time per process
// (a small queue, then 503) and a hard time/memory cap on rasterization (SR-08, ADR 0704). Fonts are the
// bundled Inter TTFs from packages/doc/assets (ADR 0014); system fonts are never scanned.

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNodeId, type ApiQuery, type Rect } from '@linorahq/shared';
import type { CachedPage } from '../worker/page.ts';
import { badRequest, QueryError } from './handlers.ts';
import { queries } from './provider.ts';
import { guarded } from '../worker/guard.ts';
import { RasterError, type Rasterizer } from './rasterizer.ts';

export const DEFAULT_MAX_SIZE = 768;
/** Upscaling cap for tiny nodes/regions. */
export const MAX_SCALE = 4;
export const MAX_SVG_CHARS = 32 * 1024 * 1024;
const QUEUE = 4;

let fontFiles: string[] | null = null;

/** Inter TTFs shipped by @linorahq/doc (resolved from the package entry, so it works from any cwd). */
export function bundledFonts(): string[] {
  if (fontFiles) return fontFiles;
  const entry = fileURLToPath(import.meta.resolve('@linorahq/doc'));
  const dir = join(dirname(entry), '..', 'assets', 'fonts');
  fontFiles = ['Inter-Regular.ttf', 'Inter-Bold.ttf'].map((f) => join(dir, f)).filter((p) => existsSync(p));
  return fontFiles;
}

export interface RenderOut {
  contentType: string;
  body: Buffer;
  width: number;
  height: number;
}

let active = 0;
const waiting: (() => void)[] = [];

async function slot(): Promise<() => void> {
  if (active >= 1) {
    if (waiting.length >= QUEUE) throw new QueryError(503, 'unavailable', 'render queue is full; retry shortly', undefined, 1);
    await new Promise<void>((r) => waiting.push(r));
  }
  active++;
  return () => {
    active--;
    waiting.shift()?.();
  };
}

function regionOf(page: CachedPage, q: ApiQuery<'render'>): { ids?: number[]; region: Rect } {
  const doc = page.doc;
  if (q.ids) {
    const parts = q.ids.split(',').map((s) => s.trim()).filter(Boolean);
    if (!parts.length || parts.length > 1000) throw badRequest('ids: 1-1000 comma-separated node ids', { ids: '1-1000 comma-separated node ids' });
    const ids: number[] = [];
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const s of parts) {
      const id = parseNodeId(s);
      const b = id === null ? null : doc.bounds(id, 'page');
      if (id === null || !b) throw badRequest(`ids: no such node ${s}`, { ids: `no such node ${s}` });
      ids.push(id);
      x0 = Math.min(x0, b.x);
      y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.w);
      y1 = Math.max(y1, b.y + b.h);
    }
    return { ids, region: { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) } };
  }
  if (q.x !== undefined || q.y !== undefined || q.w !== undefined || q.h !== undefined) {
    if (q.x === undefined || q.y === undefined || q.w === undefined || q.h === undefined) throw badRequest('x, y, w and h go together', { x: 'x, y, w and h go together' });
    return { region: { x: q.x, y: q.y, w: q.w, h: q.h } };
  }
  const b = doc.bounds(0, 'page');
  return { region: b && b.w > 0 && b.h > 0 ? b : { x: 0, y: 0, w: 1, h: 1 } };
}

export interface RenderOptions {
  /** Hard cap on one rasterization (the child is killed): 503. */
  timeoutMs: number;
  /** Wall-clock guard on the synchronous part (region + toSvg): QueryTimeout. */
  guardMs: number;
  /** Budget packages/doc's toSvg checks while it builds (SR-08); over it: 400. */
  svgTimeMs: number;
  /** The PNG renderer (a child process with hard caps). */
  raster: Rasterizer;
}

/** Errors packages/doc throws for a query field (toSvg: `region`, too complex or too slow): a 400. */
function asFieldError(err: unknown): QueryError | null {
  const f = err && typeof err === 'object' ? (err as { field?: unknown }).field : undefined;
  return typeof f === 'string' && f.length <= 64 ? badRequest(`${f}: ${(err as Error).message}`, { [f]: (err as Error).message }) : null;
}

/**
 * SVG or PNG of nodes or a region. SVG and PNG share one render slot and queue (SR-08). The SVG is built under
 * the guard with packages/doc's own output cap and time budget (it stops before building past MAX_SVG_CHARS);
 * PNG rasterization runs in the rasterizer child, killed at `timeoutMs`.
 */
export async function render(page: CachedPage, q: ApiQuery<'render'>, o: RenderOptions): Promise<RenderOut> {
  const release = await slot();
  try {
    let built;
    try {
      built = guarded(() => {
        const r = regionOf(page, q);
        const sc = Math.min(MAX_SCALE, (q.maxSize ?? DEFAULT_MAX_SIZE) / Math.max(r.region.w, r.region.h));
        return { region: r.region, scale: sc, svg: queries.toSvg(page.doc, { ids: r.ids, region: r.region, scale: sc, maxChars: MAX_SVG_CHARS, timeMs: o.svgTimeMs }) };
      }, o.guardMs);
    } catch (err) {
      throw asFieldError(err) ?? err;
    }
    const { region, scale, svg } = built;
    if (svg.length > MAX_SVG_CHARS) throw badRequest('region too complex to render; render a smaller region or fewer ids', { region: 'too many visible nodes' });
    if (q.format === 'svg') return { contentType: 'image/svg+xml', body: Buffer.from(svg), width: Math.round(region.w * scale), height: Math.round(region.h * scale) };
    const maxSize = q.maxSize ?? DEFAULT_MAX_SIZE;
    const width = Math.max(1, Math.min(maxSize, Math.round(region.w * scale)));
    try {
      const img = await o.raster.render(svg, width, bundledFonts(), o.timeoutMs);
      return { contentType: 'image/png', body: img.png, width: img.width, height: img.height };
    } catch (err) {
      if (err instanceof RasterError) {
        if (err.kind === 'timeout') throw new QueryError(503, 'unavailable', 'render took too long; render a smaller region', undefined, 1);
        if (err.kind === 'memory') throw new QueryError(503, 'unavailable', 'render exceeded its memory cap; render a smaller region or a smaller maxSize', undefined, 1);
        if (err.kind === 'crash') throw new QueryError(503, 'unavailable', 'renderer restarted; retry', undefined, 1);
        throw badRequest(`render failed: ${err.message}`, { region: err.message });
      }
      throw err;
    }
  } finally {
    release();
  }
}
