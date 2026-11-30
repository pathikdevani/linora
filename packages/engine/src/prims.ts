// GPU instance format and shared helpers (render-engine.md). Unchanged from the POC's scene.ts: the
// instance layout, chunking and LOD constants are the render path, which E1 keeps as is.
//
// Instance   = one GPU primitive (rect, ellipse, line, arrow, triangle, star, glyph). 10 x u32 = 40 bytes.
// Chunk      = 1,024 consecutive instances in paint order with cached bounds and LOD impostors.
// Paint order = doc pre-order (ADR 0024); a node owns a contiguous instance range.

export const CHUNK_SHIFT = 10;
export const CHUNK = 1 << CHUNK_SHIFT;
export const STRIDE = 10;
export const STRIDE_BYTES = STRIDE * 4;
export const MAX_PRIMS = 12_000_000;
/**
 * LOD groups: runs of up to 64 consecutive, spatially compact instances share one impostor quad. A
 * group also ends before an instance more than GROUP_JUMP away or one that would stretch it past the
 * extent limit, so a quad never smears content across empty space. The extent limit starts at
 * GROUP_EXTENT and doubles until the chunk fits in GROUPS_PER_CHUNK groups.
 */
export const GROUPS_PER_CHUNK = 64;
export const GROUP_MAX = 64;
export const GROUP_JUMP = 256; // world units
export const GROUP_EXTENT = 384; // world units
/**
 * Instances covering at least this many world units² (frames, section backgrounds, cards, images)
 * are kept out of the averaged impostors and drawn exactly, even in a LOD chunk: up to BIG_SLOTS per chunk.
 */
export const BIG_AREA = 200 * 200;
export const BIG_SLOTS = 16;
/** LOD buffer slots per chunk: the big instances, then one averaged quad per group. */
export const IMP_SLOTS = BIG_SLOTS + GROUPS_PER_CHUNK;

// instance types (= NodeKind for 0-5, shared/node-kinds.ts)
export const T_RECT = 0;
export const T_ELLIPSE = 1;
export const T_LINE = 2;
export const T_ARROW = 3;
export const T_TRIANGLE = 4;
export const T_STAR = 5;
/** One character of a text node. Radius slot = glyph index into the font atlas. */
export const T_GLYPH = 7;

/** Glyph quads extend past the advance box so overhanging ink (j, f, italics) is not clipped. */
export const GLYPH_OVERHANG = 0.1; // x line-box height

// flags word per instance: byte 0 = selected/hidden, byte 1 = 1 + remote drag slot (ADR 0501)
export const F_SELECTED = 1;
export const F_HIDDEN = 2;
export const REMOTE_SLOTS = 4;

// u32 slot indexes inside an instance
export const S_CX = 0;
export const S_CY = 1;
export const S_W = 2; // lines: length
export const S_H = 3;
export const S_ROT = 4; // radians, clockwise on screen (y down). Lines: direction p0 -> p1
export const S_SW = 5; // stroke width (inside for closed shapes, centered for lines)
export const S_RADIUS = 6; // corner radius; glyphs: atlas glyph index
export const S_FILL = 7; // RGBA8
export const S_STROKE = 8; // RGBA8
export const S_META = 9; // byte0 type, byte1 opacity

/** p' = a + (p - a) * s + t, page coordinates (same shape as shared/presence.ts Affine). */
export interface Affine {
  ax: number;
  ay: number;
  sx: number;
  sy: number;
  tx: number;
  ty: number;
}

export interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function arrowHeadLen(sw: number): number {
  return Math.max(8, sw * 4);
}

export function isLineType(t: number): boolean {
  return t === T_LINE || t === T_ARROW;
}

export function invertAffine(t: Affine): Affine {
  return { ax: t.ax + t.tx, ay: t.ay + t.ty, sx: 1 / t.sx, sy: 1 / t.sy, tx: -t.tx, ty: -t.ty };
}

export function isIdentity(t: Affine): boolean {
  return t.sx === 1 && t.sy === 1 && t.tx === 0 && t.ty === 0;
}

export function affineBox(b: Box, t: Affine): Box {
  const x0 = t.ax + (b.minX - t.ax) * t.sx + t.tx;
  const x1 = t.ax + (b.maxX - t.ax) * t.sx + t.tx;
  const y0 = t.ay + (b.minY - t.ay) * t.sy + t.ty;
  const y1 = t.ay + (b.maxY - t.ay) * t.sy + t.ty;
  return { minX: Math.min(x0, x1), minY: Math.min(y0, y1), maxX: Math.max(x0, x1), maxY: Math.max(y0, y1) };
}

export function normAngle(a: number): number {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a <= -Math.PI) a += 2 * Math.PI;
  return a;
}

const cvF = new Float32Array(1);
const cvU = new Uint32Array(cvF.buffer);
export function f2u(f: number): number {
  cvF[0] = f;
  return cvU[0];
}
export function u2f(u: number): number {
  cvU[0] = u;
  return cvF[0];
}

/** Render bounds of instance `p` in (f, u) (includes stroke caps and arrow heads) -> b[0..3]. */
export function instRenderBounds(f: Float32Array, u: Uint32Array, p: number, b: Float64Array): void {
  const o = p * STRIDE;
  const type = u[o + 9] & 255;
  const w = f[o + 2];
  const h = f[o + 3];
  const rot = f[o + 4];
  const sw = f[o + 5];
  let hw: number;
  let hh: number;
  if (type === T_LINE) {
    hw = (w + sw) * 0.5;
    hh = sw * 0.5;
  } else if (type === T_ARROW) {
    hw = (w + sw) * 0.5;
    hh = Math.max(sw, arrowHeadLen(sw) + sw) * 0.5;
  } else if (type === T_GLYPH) {
    hw = w * 0.5 + h * GLYPH_OVERHANG;
    hh = h * 0.5;
  } else {
    hw = w * 0.5;
    hh = h * 0.5;
  }
  let ex = hw;
  let ey = hh;
  if (rot !== 0) {
    const cs = Math.abs(Math.cos(rot));
    const sn = Math.abs(Math.sin(rot));
    ex = cs * hw + sn * hh;
    ey = sn * hw + cs * hh;
  }
  b[0] = f[o] - ex;
  b[1] = f[o + 1] - ey;
  b[2] = f[o] + ex;
  b[3] = f[o + 1] + ey;
}

/** Geometric bounds of instance `p` (what a selection box shows): line endpoints, shape box. */
export function instGeomBounds(f: Float32Array, u: Uint32Array, p: number, b: Float64Array): void {
  const o = p * STRIDE;
  const type = u[o + 9] & 255;
  const w = f[o + 2];
  const h = f[o + 3];
  const rot = f[o + 4];
  let ex: number;
  let ey: number;
  if (type === T_LINE || type === T_ARROW) {
    ex = Math.abs(Math.cos(rot)) * w * 0.5;
    ey = Math.abs(Math.sin(rot)) * w * 0.5;
  } else if (rot === 0) {
    ex = w * 0.5;
    ey = h * 0.5;
  } else {
    const cs = Math.abs(Math.cos(rot));
    const sn = Math.abs(Math.sin(rot));
    ex = (cs * w + sn * h) * 0.5;
    ey = (sn * w + cs * h) * 0.5;
  }
  b[0] = f[o] - ex;
  b[1] = f[o + 1] - ey;
  b[2] = f[o] + ex;
  b[3] = f[o + 1] + ey;
}

/** Point-in-instance test (POC Scene.hitPrim), `tol` widens strokes. */
export function instHit(f: Float32Array, u: Uint32Array, p: number, x: number, y: number, tol: number): boolean {
  const o = p * STRIDE;
  const type = u[o + 9] & 255;
  const w = f[o + 2];
  const h = f[o + 3];
  const rot = f[o + 4];
  let dx = x - f[o];
  let dy = y - f[o + 1];
  if (rot !== 0) {
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    const lx = dx * c + dy * s;
    const ly = -dx * s + dy * c;
    dx = lx;
    dy = ly;
  }
  switch (type) {
    case T_RECT:
    case T_STAR:
    case T_GLYPH:
      return Math.abs(dx) <= w * 0.5 && Math.abs(dy) <= h * 0.5;
    case T_ELLIPSE: {
      const a = w * 0.5;
      const bb = h * 0.5;
      if (a <= 0 || bb <= 0) return false;
      return (dx * dx) / (a * a) + (dy * dy) / (bb * bb) <= 1;
    }
    case T_TRIANGLE: {
      if (Math.abs(dy) > h * 0.5 || h <= 0) return false;
      return Math.abs(dx) <= w * 0.5 * ((dy + h * 0.5) / h);
    }
    default: {
      const sw = f[o + 5];
      const r = sw * 0.5 + tol;
      const ex = Math.max(Math.abs(dx) - w * 0.5, 0);
      if (ex * ex + dy * dy <= r * r) return true;
      if (type === T_ARROW) {
        const H = arrowHeadLen(sw);
        return dx >= w * 0.5 - H && dx <= w * 0.5 + r && Math.abs(dy) <= H * 0.5 + r;
      }
      return false;
    }
  }
}
