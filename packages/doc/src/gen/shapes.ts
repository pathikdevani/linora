// Random-shape generator (port of the POC's src/stress.ts): `n` shapes laid out block by block in
// Z-order so every 1,024 consecutive shapes are spatially tight (engine chunk bounds), emitted as
// CREATE_BULK blocks of at most `blockNodes` nodes (each well under MAX_MESSAGE_BYTES).
// Coordinates follow the doc model: x/y = top-left of the unrotated box (lines: w = length, h = 0).

import { NodeKind, ROOT_ID, makeNodeId, type NodeId } from '@linorahq/shared';
import { GenBlockWriter } from './blockWriter.ts';

export type ShapeMix = 'mixed' | 'rect' | 'ellipse' | 'line' | 'star';

export interface ShapesOptions {
  /** Author clientId (ids are makeNodeId(client, firstCounter + i)). */
  client: number;
  firstCounter?: number;
  mix?: ShapeMix;
  seed?: number;
  /** Parent of the shapes (default: the page root) and the sequential key index of the first one. */
  parent?: NodeId;
  firstKey?: number;
  /** Top-left of the generated area. */
  ox?: number;
  oy?: number;
  blockNodes?: number;
}

export interface GenResult {
  blocks: Uint8Array[];
  nodes: number;
  nextCounter: number;
  nextKey: number;
  bounds: { x: number; y: number; w: number; h: number };
}

/** RGBA8 from "RRGGBB" (opaque). */
export function hexRgba(hex: string, a = 255): number {
  const n = parseInt(hex, 16);
  return (((n >> 16) & 255) | (((n >> 8) & 255) << 8) | ((n & 255) << 16) | (a << 24)) >>> 0;
}

export function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PALETTE = ['0D99FF', '14AE5C', 'FFCD29', 'F24822', '9747FF', 'FF7262', '1ABCFE', 'A259FF', '0ACF83', 'FFC700', '667799', 'FF8577', '00B5CE', 'E4A951', '5551FF', 'C7B9FF'].map((h) => hexRgba(h));
const STROKES = ['1E1E1E', '2C2C2C', '0B5394', '7F1D1D'].map((h) => hexRgba(h));
const CELL = 100;
const BLOCK = 32; // 32x32 cells = one 1,024-shape chunk

/** Every other bit (Morton decode) of a 10-bit index -> 5-bit coordinate. */
function compact(v: number): number {
  v &= 0x155;
  v = (v | (v >> 1)) & 0x133;
  v = (v | (v >> 2)) & 0x10f;
  v = (v | (v >> 4)) & 0x01f;
  return v;
}

export function generateShapes(n: number, opts: ShapesOptions): GenResult {
  const mix = opts.mix ?? 'mixed';
  const rnd = mulberry32(opts.seed ?? n * 7919);
  const ox = opts.ox ?? 0;
  const oy = opts.oy ?? 0;
  const parent = opts.parent ?? ROOT_ID;
  const blockNodes = opts.blockNodes ?? 50_000;
  let counter = opts.firstCounter ?? 1;
  let key = opts.firstKey ?? 0;
  const blocksX = Math.max(1, Math.ceil(Math.sqrt(n) / BLOCK));
  const w = new GenBlockWriter(Math.min(n, blockNodes));
  const blocks: Uint8Array[] = [];
  let maxX = ox;
  let maxY = oy;
  for (let k = 0; k < n; k++) {
    const block = k >> 10;
    const within = k & 1023;
    const gx = (block % blocksX) * BLOCK + compact(within);
    const gy = Math.floor(block / blocksX) * BLOCK + compact(within >> 1);
    const cellX = ox + gx * CELL;
    const cellY = oy + gy * CELL;
    if (cellX + CELL > maxX) maxX = cellX + CELL;
    if (cellY + CELL > maxY) maxY = cellY + CELL;
    const r = rnd();
    let kind: number;
    switch (mix) {
      case 'rect':
        kind = NodeKind.RECT;
        break;
      case 'ellipse':
        kind = NodeKind.ELLIPSE;
        break;
      case 'line':
        kind = r < 0.7 ? NodeKind.LINE : NodeKind.ARROW;
        break;
      case 'star':
        kind = r < 0.5 ? NodeKind.STAR : NodeKind.POLYGON;
        break;
      default:
        kind = r < 0.35 ? NodeKind.RECT : r < 0.65 ? NodeKind.ELLIPSE : r < 0.75 ? NodeKind.POLYGON : r < 0.85 ? NodeKind.STAR : r < 0.95 ? NodeKind.LINE : NodeKind.ARROW;
    }
    const i = w.add(makeNodeId(opts.client, counter++), kind, 0, key++);
    const color = PALETTE[(rnd() * PALETTE.length) | 0];
    if (kind === NodeKind.LINE || kind === NodeKind.ARROW) {
      const len = 40 + rnd() * 45;
      w.x[i] = cellX + CELL / 2 - len / 2;
      w.y[i] = cellY + CELL / 2;
      w.w[i] = len;
      w.rotation[i] = (rnd() - 0.5) * 2 * Math.PI;
      w.strokeWidth[i] = 2 + Math.floor(rnd() * 3);
      w.stroke[i] = color;
    } else {
      const s = 50 + rnd() * 40;
      const bw = Math.min(96, Math.round(s * (0.75 + rnd() * 0.5)));
      const bh = Math.min(96, Math.round(s * (0.75 + rnd() * 0.5)));
      const cx = cellX + CELL / 2 + Math.round((rnd() - 0.5) * (CELL - bw) * 0.6);
      const cy = cellY + CELL / 2 + Math.round((rnd() - 0.5) * (CELL - bh) * 0.6);
      w.x[i] = cx - bw / 2;
      w.y[i] = cy - bh / 2;
      w.w[i] = bw;
      w.h[i] = bh;
      w.rotation[i] = rnd() < 0.15 ? (rnd() - 0.5) * 0.8 : 0;
      const stroked = rnd() < 0.3;
      if (kind === NodeKind.RECT && rnd() < 0.5) w.radius[i] = 4 + Math.round(rnd() * 10);
      w.fill[i] = color;
      if (stroked) {
        w.strokeWidth[i] = 2;
        w.stroke[i] = STROKES[(rnd() * STROKES.length) | 0];
      }
    }
    if (w.n === blockNodes) {
      blocks.push(w.finish(parent));
      w.reset();
    }
  }
  if (w.n > 0) blocks.push(w.finish(parent));
  return { blocks, nodes: n, nextCounter: counter, nextKey: key, bounds: { x: ox, y: oy, w: maxX - ox, h: maxY - oy } };
}
