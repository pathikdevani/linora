// Test helpers: seeded RNG and a random op generator that mixes valid and invalid ops over a doc.

import {
  COUNTER_LIMIT,
  NodeKind,
  OpKind,
  Prop,
  ROOT_ID,
  ValueType,
  makeNodeId,
  type NodeId,
  type Op,
  type PropValue,
  type RestoreOp,
  type SetGeometryOp,
} from '@linorahq/shared';
import { encodeBlock, type BlockNode } from '../src/codec/block.ts';
import type { Doc } from '../src/doc.ts';
import { keyBetween } from '../src/keys.ts';
import { PROP_TYPE, propAllowed } from '../src/rules.ts';

export type Rng = () => number;

export function rng(seed: number): Rng {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = <T>(r: Rng, a: readonly T[]): T => a[Math.floor(r() * a.length)];

const ALL_KINDS = [NodeKind.RECT, NodeKind.ELLIPSE, NodeKind.LINE, NodeKind.ARROW, NodeKind.POLYGON, NodeKind.STAR, NodeKind.PATH, NodeKind.TEXT, NodeKind.FRAME, NodeKind.GROUP];
const BAD_KINDS = [7, NodeKind.PAGE, 12, 31];
const BAD_KEYS = ['', 'a', 'a00', '!!', 'b1', 'A' + '0'.repeat(26)];

/** A random prop value; `valid` = within the rules (it may still not apply to the node's kind). */
export function randomProp(r: Rng, valid: boolean): PropValue {
  const which = Math.floor(r() * 24);
  switch (which) {
    case 0:
      return { p: Prop.NAME, v: valid ? pick(r, ['', 'Card', 'Hero ✓', 'x'.repeat(40)]) : 'x'.repeat(1100) };
    case 1:
      return { p: Prop.VISIBLE, v: r() < 0.5 };
    case 2:
      return { p: Prop.LOCKED, v: r() < 0.5 };
    case 3:
    case 4:
      return { p: which === 3 ? Prop.X : Prop.Y, v: valid ? (r() - 0.5) * 2000 : pick(r, [2e6, NaN, Infinity]) };
    case 5:
    case 6:
      return { p: which === 5 ? Prop.W : Prop.H, v: valid ? r() * 500 : -5 };
    case 7:
      return { p: Prop.ROTATION, v: valid ? (r() < 0.3 ? 0 : (r() - 0.5) * 6) : NaN };
    case 8:
      return { p: Prop.OPACITY, v: valid ? pick(r, [1, 0.5, 0.25, 0, 0.123]) : 2 };
    case 9:
      return { p: Prop.FILL, v: pick(r, [0, 0xff0000ff, 0xff00ff00, 0x80ffffff, 0xff123456]) };
    case 10:
      return { p: Prop.STROKE, v: pick(r, [0, 0xff000000, 0xff0000ff]) };
    case 11:
      return { p: Prop.STROKE_WIDTH, v: valid ? pick(r, [0, 1, 2, 3.5]) : -1 };
    case 12:
      return { p: Prop.CORNER_RADIUS, v: valid ? pick(r, [0, 4, 8, 12.5]) : -2 };
    case 13:
      return { p: Prop.CLIP_CONTENT, v: r() < 0.5 };
    case 14:
      return { p: Prop.POINTS, v: valid ? new Float32Array([0, 0, 10, 5, 20, 0]) : new Float32Array([1, 2, 3]) };
    case 15:
      return { p: Prop.TEXT, v: valid ? pick(r, ['', 'Hello', 'Ship faster ✓', 'a'.repeat(100)]) : '﻿bom' };
    case 16:
      return { p: Prop.FONT_SIZE, v: valid ? pick(r, [16, 12, 44, 18.5]) : 0 };
    case 17:
      return { p: Prop.FONT_WEIGHT, v: valid ? pick(r, [400, 700]) : 50 };
    case 18:
      return { p: Prop.TEXT_ALIGN, v: valid ? pick(r, [0, 1, 2]) : 3 };
    case 19:
      return { p: Prop.LINE_HEIGHT, v: valid ? pick(r, [0, 24, 30]) : -3 };
    case 20:
      return { p: Prop.TEXT_SIZING, v: valid ? pick(r, [0, 1, 2]) : 9 };
    case 21:
      return { p: 70, t: ValueType.F64, v: valid ? pick(r, [0, 0.1, 42]) : 0 };
    case 22:
      return { p: 200, t: ValueType.STRING, v: valid ? pick(r, ['', 'ext']) : '﻿x' };
    default:
      return { p: 300, t: ValueType.U32, v: pick(r, [0, 7, 0xffffffff]) };
  }
}

/** A random prop that applies to `kind` with probability `fit` (else any prop). */
export function propFor(r: Rng, kind: number, valid: boolean, fit = 0.9): PropValue {
  const wantFit = r() < fit;
  for (let tries = 0; tries < 20; tries++) {
    const pv = randomProp(r, valid);
    if (!wantFit || !PROP_TYPE[pv.p] || propAllowed(pv.p, kind)) return pv;
  }
  return randomProp(r, valid);
}

/** Live node ids of a doc, pre-order. */
export function liveIds(doc: Doc): NodeId[] {
  const out: NodeId[] = [];
  doc.forEachPreorder(ROOT_ID, (h) => {
    out.push(doc.idOf(h));
  });
  return out;
}

export interface GenState {
  counters: Map<number, number>;
  /** RESTORE ops captured from DELETE inverses (any client), for later undo by anyone. */
  restores: RestoreOp[];
}

export function newGenState(): GenState {
  return { counters: new Map(), restores: [] };
}

function nextId(st: GenState, client: number): NodeId {
  const c = (st.counters.get(client) ?? 1) + 1;
  st.counters.set(client, c);
  return makeNodeId(client, c);
}

function randomKey(r: Rng, valid: boolean): string {
  if (!valid) return pick(r, BAD_KEYS);
  const a = r() < 0.5 ? null : keyBetween(null, null);
  return r() < 0.5 ? keyBetween(a, null) : pick(r, ['a0', 'a1', 'a0V', 'b10', 'Zz', 'a0' + '1'.repeat(12)]);
}

/** Per-batch view of the doc for the generator (computed once per batch, may go stale within it). */
export interface GenContext {
  ids: NodeId[];
  containers: NodeId[];
  leaves: NodeId[];
  /** Above this many nodes deletes become more likely, so the doc stays bounded. */
  big: boolean;
}

export function genContext(doc: Doc, maxNodes = 3000): GenContext {
  const ids: NodeId[] = [];
  const containers: NodeId[] = [];
  const leaves: NodeId[] = [];
  doc.forEachPreorder(ROOT_ID, (h) => {
    const id = doc.idOf(h);
    ids.push(id);
    const k = doc.kindAt(h);
    if (k === NodeKind.FRAME || k === NodeKind.GROUP || k === NodeKind.PAGE) containers.push(id);
    if (doc.firstChild(h) < 0) leaves.push(id);
  });
  return { ids, containers, leaves, big: ids.length > maxNodes };
}

/** One random op by `client` against `doc` (mostly valid, a fair share invalid in one way or another). */
export function randomOp(r: Rng, doc: Doc, st: GenState, client: number, ctx: GenContext): Op {
  const { ids, containers, leaves } = ctx;
  const missing = () => makeNodeId(1 + Math.floor(r() * 4), 900000 + Math.floor(r() * 1000));
  const anyNode = () => (ids.length && r() < 0.9 ? pick(r, ids) : missing());
  const roll = ctx.big && r() < 0.3 ? 0.76 : r();
  if (roll < 0.42) {
    const id = r() < 0.9 ? nextId(st, client) : r() < 0.5 ? nextId(st, client === 1 ? 2 : 1) : anyNode();
    const kind = r() < 0.95 ? pick(r, ALL_KINDS) : pick(r, BAD_KINDS);
    const pr = r();
    const parent = pr < 0.75 ? pick(r, containers) : pr < 0.85 ? anyNode() : pr < 0.95 ? missing() : ROOT_ID;
    const props: PropValue[] = [];
    const np = Math.floor(r() * 4);
    for (let i = 0; i < np; i++) props.push(propFor(r, kind, r() < 0.97));
    if (r() < 0.01) props.push({ p: Prop.PARENT_INDEX, v: { parent: ROOT_ID, key: 'a0' } });
    return { k: OpKind.CREATE, id, kind: kind as NodeKind, parent, key: randomKey(r, r() < 0.95), props };
  }
  if (roll >= 0.66 && roll < 0.74) return randomBulkGeometryOp(r, anyNode, roll < 0.70);
  if (roll < 0.74) {
    const id = r() < 0.97 ? anyNode() : ROOT_ID;
    const kind = doc.kindOf(id);
    const props: PropValue[] = [];
    const np = 1 + Math.floor(r() * 3);
    for (let i = 0; i < np; i++) props.push(propFor(r, kind < 0 ? 0 : kind, r() < 0.97));
    if (r() < 0.2) {
      const pr = r();
      const parent = pr < 0.7 ? pick(r, containers) : pr < 0.8 ? id : pr < 0.9 ? anyNode() : missing();
      props.push({ p: Prop.PARENT_INDEX, v: { parent, key: randomKey(r, r() < 0.95) } });
      if (r() < 0.05) props.push({ p: Prop.PARENT_INDEX, v: { parent: ROOT_ID, key: 'a5' } });
    }
    return { k: OpKind.SET, id, props };
  }
  if (roll < 0.80) {
    // mostly leaves, sometimes whole subtrees
    const n = 1 + Math.floor(r() * 2);
    const del: NodeId[] = [];
    for (let i = 0; i < n; i++) del.push(r() < 0.98 ? (leaves.length && r() < 0.8 ? pick(r, leaves) : anyNode()) : ROOT_ID);
    return { k: OpKind.DELETE, ids: del };
  }
  if (roll < 0.90) {
    const n = 1 + Math.floor(r() * 5);
    const parent = r() < 0.85 ? pick(r, containers) : anyNode();
    const nodes: BlockNode[] = [];
    for (let i = 0; i < n; i++) {
      const kind = i === 0 && r() < 0.6 ? NodeKind.FRAME : r() < 0.97 ? pick(r, ALL_KINDS) : pick(r, BAD_KINDS);
      const inBlockParents = nodes.filter((nd) => nd.kind === NodeKind.FRAME || nd.kind === NodeKind.GROUP);
      const p = inBlockParents.length && r() < 0.6 ? pick(r, inBlockParents).id : i > 0 && r() < 0.05 ? nodes[0].id : parent;
      let id = r() < 0.95 ? nextId(st, client) : r() < 0.5 ? nextId(st, client % 4 + 1) : anyNode();
      if (i > 0 && r() < 0.03) id = nodes[0].id;
      const props: PropValue[] = [];
      const np = Math.floor(r() * 3);
      for (let j = 0; j < np; j++) {
        const pv = propFor(r, kind, r() < 0.97);
        if (!props.some((q) => q.p === pv.p)) props.push(pv);
      }
      nodes.push({ id, kind: kind as NodeKind, parent: p, key: randomKey(r, r() < 0.97), props });
    }
    const block = encodeBlock(parent, nodes);
    if (r() < 0.04) {
      // malformed: truncated, a bad version byte or random garbage
      const m = r();
      return { k: OpKind.CREATE_BULK, block: m < 0.4 ? block.slice(0, Math.floor(r() * block.length)) : m < 0.7 ? Uint8Array.of(9, ...block.subarray(1)) : Uint8Array.from({ length: 1 + Math.floor(r() * 20) }, () => Math.floor(r() * 256)) };
    }
    return { k: OpKind.CREATE_BULK, block };
  }
  if (st.restores.length > 0) return pick(r, st.restores);
  return { k: OpKind.DELETE, ids: [anyNode()] };
}

const GEOMETRY_KEYS = ['x', 'y', 'w', 'h', 'rotation'] as const;

/** A TRANSFORM (or SET_GEOMETRY) over a few random ids: mostly valid, some invalid in one way. */
function randomBulkGeometryOp(r: Rng, anyNode: () => NodeId, transform: boolean): Op {
  const set = new Set<NodeId>();
  const n = r() < 0.05 ? 0 : 1 + Math.floor(r() * 6);
  for (let i = 0; i < n; i++) set.add(anyNode());
  if (r() < 0.02) set.add(ROOT_ID);
  const ids = Float64Array.from([...set].sort((a, b) => a - b));
  const bad = r() < 0.04;
  if (transform) {
    const d = () => (r() < 0.5 ? Math.round(r() * 200 - 100) : (r() - 0.5) * 1000);
    let dx = d();
    let dy = d();
    if (bad) {
      const v = pick(r, [NaN, Infinity, 3e6, -2.5e6]);
      if (r() < 0.5) dx = v;
      else dy = v;
    }
    return { k: OpKind.TRANSFORM, ids, dx, dy };
  }
  const op: SetGeometryOp = { k: OpKind.SET_GEOMETRY, ids };
  const mask = r() < 0.03 ? 0 : 1 + Math.floor(r() * 31);
  for (let b = 0; b < 5; b++) {
    if ((mask & (1 << b)) === 0) continue;
    const col = new Float32Array(ids.length);
    for (let i = 0; i < col.length; i++) col[i] = b === 4 ? (r() - 0.5) * 7 : b >= 2 ? r() * 300 : (r() - 0.5) * 2000;
    op[GEOMETRY_KEYS[b]] = col;
  }
  if (bad && mask !== 0 && ids.length > 0) {
    const b = GEOMETRY_KEYS.findIndex((k) => op[k] !== undefined);
    op[GEOMETRY_KEYS[b]]![Math.floor(r() * ids.length)] = b >= 2 && b < 4 ? -1 : pick(r, [NaN, 2e6]);
  }
  return op;
}

/** Builds a random tree of `n` nodes under the root via ops by `client` (all valid). */
export function randomTreeOps(r: Rng, n: number, client: number, st: GenState): Op[] {
  const ops: Op[] = [];
  const containers: NodeId[] = [ROOT_ID];
  const lastKey = new Map<NodeId, string>();
  for (let i = 0; i < n; i++) {
    const parent = pick(r, containers);
    const key = keyBetween(lastKey.get(parent) ?? null, null);
    lastKey.set(parent, key);
    const kind = r() < 0.2 ? NodeKind.FRAME : r() < 0.1 ? NodeKind.TEXT : pick(r, ALL_KINDS);
    const id = nextId(st, client);
    const props: PropValue[] = [
      { p: Prop.X, v: Math.fround(r() * 1000) },
      { p: Prop.Y, v: Math.fround(r() * 1000) },
      { p: Prop.W, v: Math.fround(10 + r() * 100) },
      { p: Prop.H, v: Math.fround(10 + r() * 100) },
    ];
    if (kind === NodeKind.TEXT) props.push({ p: Prop.TEXT, v: `text ${i}` });
    if (kind !== NodeKind.TEXT && kind !== NodeKind.PATH && kind !== NodeKind.LINE && kind !== NodeKind.ARROW && kind !== NodeKind.GROUP) props.push({ p: Prop.FILL, v: 0xff000000 | Math.floor(r() * 0xffffff) });
    ops.push({ k: OpKind.CREATE, id, kind, parent, key, props });
    if (kind === NodeKind.FRAME) containers.push(id);
  }
  return ops;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export { COUNTER_LIMIT };
