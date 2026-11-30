// Text rendering support: an SDF glyph atlas of the bundled Inter (ADR 0014).
//
// Cell layout, advances and the line box come from the shared font metrics (@linorahq/doc/text FONT_METRICS),
// so glyph placement is deterministic and equals what every peer measures. Glyph shapes are rasterized
// with Canvas2D in the bundled Inter once its FontFace has loaded (until then in a system fallback, same
// cells), turned into a signed distance field (Felzenszwalb EDT seeded with anti-aliased coverage, as in
// Mapbox TinySDF) and sampled by the shader, so one 48px atlas stays crisp at any zoom. A text node owns
// one GLYPH instance per visible character (derive.ts), so text goes through the same instanced
// pipeline, culling, LOD and hit testing as every other shape.

import { FONT_METRICS } from '@linorahq/doc/text';

export const FONT_PX = 48; // atlas font size
export const SDF_PAD = 8; // empty border around each glyph = SDF spread, in atlas px
export const SDF_CUTOFF = 0.5;
const FIRST = FONT_METRICS.first;
const LAST = FONT_METRICS.last;
export const GLYPHS_PER_WEIGHT = LAST - FIRST + 1;
/** CSS family of the bundled font once loaded (loadBundledFont). */
export const BUNDLED_FAMILY = 'Linora Inter';
const FALLBACK_FAMILY = 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const WEIGHTS = [400, 700];
const COLS = 16;

export interface FontAtlas {
  width: number;
  height: number;
  cols: number;
  cellW: number;
  cellH: number;
  /** Line box height in atlas px (ascent + descent); a glyph instance's height maps to this. */
  line: number;
  /** Baseline and x-height, atlas px from the top of the line box (greeked text is drawn as an x-height bar). */
  baseline: number;
  xHeight: number;
  data: Uint8Array;
  /** Advance width per glyph index, atlas px (from the shared metrics). */
  adv: Float32Array;
  /** Fraction of the glyph's advance x line box that is ink (for LOD color and greeked text). */
  ink: Float32Array;
  /** Family the glyphs were rasterized with. */
  family: string;
}

const INF = 1e20;

function edt1d(grid: Float64Array, offset: number, stride: number, length: number, f: Float64Array, v: Uint16Array, z: Float64Array) {
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  f[0] = grid[offset];
  for (let q = 1, k = 0, s = 0; q < length; q++) {
    f[q] = grid[offset + q * stride];
    const q2 = q * q;
    do {
      const r = v[k];
      s = (f[q] - f[r] + q2 - r * r) / (q - r) / 2;
    } while (s <= z[k] && --k > -1);
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }
  for (let q = 0, k = 0; q < length; q++) {
    while (z[k + 1] < q) k++;
    const r = v[k];
    const qr = q - r;
    grid[offset + q * stride] = f[r] + qr * qr;
  }
}

function edt(grid: Float64Array, w: number, h: number) {
  const n = Math.max(w, h);
  const f = new Float64Array(n);
  const v = new Uint16Array(n);
  const z = new Float64Array(n + 1);
  for (let x = 0; x < w; x++) edt1d(grid, x, w, h, f, v, z);
  for (let y = 0; y < h; y++) edt1d(grid, y * w, 1, w, f, v, z);
}

export function glyphIndex(code: number, bold: boolean): number {
  if (code < FIRST || code > LAST) code = 63; // '?'
  return code - FIRST + (bold ? GLYPHS_PER_WEIGHT : 0);
}

/** Rasterizes the atlas with `family`; layout and advances come from the shared metrics. */
function build(family: string): FontAtlas {
  const n = GLYPHS_PER_WEIGHT * WEIGHTS.length;
  const M = FONT_METRICS;
  const px = FONT_PX / M.unitsPerEm;
  const adv = new Float32Array(n);
  let maxAdv = 0;
  WEIGHTS.forEach((_wt, wi) => {
    const a = wi === 0 ? M.regular : M.bold;
    for (let g = 0; g < GLYPHS_PER_WEIGHT; g++) {
      adv[g + wi * GLYPHS_PER_WEIGHT] = a[g] * px;
      maxAdv = Math.max(maxAdv, a[g] * px);
    }
  });
  const asc = M.ascender * px;
  const desc = -M.descender * px;
  const xh = M.xHeight * px;
  const line = Math.ceil(asc + desc);
  const cellW = Math.ceil(maxAdv) + 2 * SDF_PAD;
  const cellH = line + 2 * SDF_PAD;
  const rows = Math.ceil(n / COLS);
  const width = COLS * cellW;
  const height = rows * cellH;

  const cv = document.createElement('canvas');
  cv.width = width;
  cv.height = height;
  const ctx = cv.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'alphabetic';
  WEIGHTS.forEach((wt, wi) => {
    ctx.font = `${wt} ${FONT_PX}px ${family}`;
    for (let c = FIRST; c <= LAST; c++) {
      const g = c - FIRST + wi * GLYPHS_PER_WEIGHT;
      const x = (g % COLS) * cellW + SDF_PAD;
      const y = Math.floor(g / COLS) * cellH + SDF_PAD + asc;
      ctx.fillText(String.fromCharCode(c), x, y);
    }
  });
  const pxd = ctx.getImageData(0, 0, width, height).data;

  const size = width * height;
  const outer = new Float64Array(size).fill(INF);
  const inner = new Float64Array(size);
  const ink = new Float32Array(n);
  for (let i = 0; i < size; i++) {
    const a = pxd[i * 4 + 3] / 255;
    if (a === 0) continue;
    const gx = Math.floor((i % width) / cellW);
    const gy = Math.floor(i / width / cellH);
    const g = gy * COLS + gx;
    if (g < n) ink[g] += a;
    if (a === 1) {
      outer[i] = 0;
      inner[i] = INF;
    } else {
      const d = 0.5 - a;
      outer[i] = d > 0 ? d * d : 0;
      inner[i] = d < 0 ? d * d : 0;
    }
  }
  for (let g = 0; g < n; g++) ink[g] = adv[g] > 0 ? Math.min(1, ink[g] / (adv[g] * line)) : 0;
  edt(outer, width, height);
  edt(inner, width, height);
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const d = Math.sqrt(outer[i]) - Math.sqrt(inner[i]); // > 0 outside the glyph, atlas px
    data[i] = Math.max(0, Math.min(255, Math.round(255 - 255 * (d / SDF_PAD + SDF_CUTOFF))));
  }
  return { width, height, cols: COLS, cellW, cellH, line, baseline: asc, xHeight: xh, data, adv, ink, family };
}

/** The current atlas (replaced in place by loadBundledFont: same object, new pixels and ink). */
export const FONT: FontAtlas = build(FALLBACK_FAMILY);

let loading: Promise<boolean> | null = null;

/**
 * Loads the bundled Inter (woff2 URLs, regular + bold) through FontFace and re-rasterizes FONT with it.
 * Resolves true once FONT holds Inter glyphs (callers then re-upload the atlas, relink the fragment
 * shader for the new ink values and re-derive text). Layout never changes: it comes from the metrics.
 */
export function loadBundledFont(urls: { regular: string; bold: string }): Promise<boolean> {
  if (loading) return loading;
  loading = (async () => {
    if (typeof FontFace === 'undefined' || !document.fonts) return false;
    const faces = [
      new FontFace(BUNDLED_FAMILY, `url(${urls.regular})`, { weight: '400' }),
      new FontFace(BUNDLED_FAMILY, `url(${urls.bold})`, { weight: '700' }),
    ];
    try {
      await Promise.all(faces.map((f) => f.load()));
    } catch {
      return false;
    }
    for (const f of faces) document.fonts.add(f);
    Object.assign(FONT, build(`"${BUNDLED_FAMILY}"`));
    return true;
  })();
  return loading;
}
