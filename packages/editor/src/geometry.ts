// Doc-side geometry for editor commands (editor.md): page <-> parent space, transforms as SET ops,
// line endpoints, z-order re-keying, selection summaries. Pure functions over the DocCore contract
// (handles in, ops out); the engine only previews (GPU xf) and the doc applies the ops.
//
// Coordinates follow props.ts: x/y = top-left of the unrotated box in the parent's space, rotation
// about the box center, lines are (x, y, w = length, h = 0, rotation = direction).

import { KIND_MASK, NodeKind, OpKind, Prop, PROP_INFO, ROOT_ID, TextSizing, maskHas, type DocCore, type NodeId, type Op, type PropValue } from '@linorahq/shared';
import { nKeysBetween, writeSequentialKey } from '@linorahq/doc';
import { createTextMeasurer } from '@linorahq/doc/text';

/** p' = a + (p - a) * s + t (page coordinates; same as the engine's Affine). */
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

const measurer = createTextMeasurer();

export function isContainerKind(kind: number): boolean {
  return kind === NodeKind.PAGE || kind === NodeKind.FRAME || kind === NodeKind.GROUP;
}

export function normAngle(a: number): number {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a <= -Math.PI) a += 2 * Math.PI;
  return a;
}

export function kindOf(doc: DocCore, h: number): number {
  return doc.cols.kindFlags[h] & KIND_MASK;
}

/** Local -> parent matrix of h (doc localMatrix): [a, b, c, d, e, f]. */
function localMatrix(doc: DocCore, h: number, out: Float64Array) {
  const c = doc.cols;
  const r = c.rotation ? c.rotation[h] : 0;
  const x = c.x[h];
  const y = c.y[h];
  if (r === 0) {
    out.set([1, 0, 0, 1, x, y]);
    return;
  }
  const cx = c.w[h] / 2;
  const cy = c.h[h] / 2;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  out.set([cos, sin, -sin, cos, x + cx - cos * cx + sin * cy, y + cy - sin * cx - cos * cy]);
}

/** Page matrix of h's own coordinate space (identity for the root). */
export function worldMatrix(doc: DocCore, h: number, out = new Float64Array(6)): Float64Array {
  out.set([1, 0, 0, 1, 0, 0]);
  const m = new Float64Array(6);
  for (let c = h; c > 0; c = doc.cols.parent[c]) {
    localMatrix(doc, c, m);
    const a = m[0] * out[0] + m[2] * out[1];
    const b = m[1] * out[0] + m[3] * out[1];
    const cc = m[0] * out[2] + m[2] * out[3];
    const d = m[1] * out[2] + m[3] * out[3];
    const e = m[0] * out[4] + m[2] * out[5] + m[4];
    const f = m[1] * out[4] + m[3] * out[5] + m[5];
    out.set([a, b, cc, d, e, f]);
  }
  return out;
}

/** Page matrix of h's parent space. */
export function parentMatrix(doc: DocCore, h: number): Float64Array {
  const p = doc.cols.parent[h];
  return p > 0 ? worldMatrix(doc, p) : new Float64Array([1, 0, 0, 1, 0, 0]);
}

export function apply(m: Float64Array, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** Inverse of a rotation+translation matrix applied to a point. */
export function applyInv(m: Float64Array, x: number, y: number): [number, number] {
  const dx = x - m[4];
  const dy = y - m[5];
  return [m[0] * dx + m[1] * dy, m[2] * dx + m[3] * dy];
}

const rotOf = (m: Float64Array) => Math.atan2(m[1], m[0]);

/** Page point -> the local space of container h (h <= 0: the page root, identity). */
export function pageToLocal(doc: DocCore, h: number, x: number, y: number): [number, number] {
  return h > 0 ? applyInv(worldMatrix(doc, h), x, y) : [x, y];
}

/** Page-space rotation of h's own axes (0 for the page root). */
export function worldRotation(doc: DocCore, h: number): number {
  return h > 0 ? rotOf(worldMatrix(doc, h)) : 0;
}

/** Selected handles that have no selected ancestor (they carry their subtrees). */
export function topMost(doc: DocCore, sel: ArrayLike<number>, isSelected: (h: number) => boolean): number[] {
  const out: number[] = [];
  const parent = doc.cols.parent;
  outer: for (let i = 0; i < sel.length; i++) {
    for (let a = parent[sel[i]]; a > 0; a = parent[a]) if (isSelected(a)) continue outer;
    out.push(sel[i]);
  }
  return out;
}

/** Page-space endpoints of a line/arrow. */
export function lineEnds(doc: DocCore, h: number): [number, number, number, number] {
  const c = doc.cols;
  const P = parentMatrix(doc, h);
  const r = (c.rotation ? c.rotation[h] : 0) + rotOf(P);
  const [cx, cy] = apply(P, c.x[h] + c.w[h] / 2, c.y[h] + c.h[h] / 2);
  const hx = (Math.cos(r) * c.w[h]) / 2;
  const hy = (Math.sin(r) * c.w[h]) / 2;
  return [cx - hx, cy - hy, cx + hx, cy + hy];
}

/** Props placing a line/arrow (or a new one under `parent`) with page-space endpoints. */
export function lineProps(P: Float64Array, x0: number, y0: number, x1: number, y1: number, keepRot: number | null = null): PropValue[] {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  const ang = len > 0 ? Math.atan2(dy, dx) : (keepRot ?? 0);
  const [cx, cy] = applyInv(P, (x0 + x1) / 2, (y0 + y1) / 2);
  return [
    { p: Prop.X, v: cx - len / 2 },
    { p: Prop.Y, v: cy },
    { p: Prop.W, v: len },
    { p: Prop.ROTATION, v: normAngle(ang - rotOf(P)) },
  ];
}

const SYM_KINDS = new Set<number>([NodeKind.RECT, NodeKind.ELLIPSE, NodeKind.FRAME, NodeKind.TEXT, NodeKind.GROUP]);

function textHeight(doc: DocCore, h: number, w: number): number | null {
  const v = doc.textView(h);
  if (!v) return null;
  const s = String(doc.get(doc.idOf(h), Prop.TEXT) ?? '');
  return measurer.measure(s, v.fontSize, v.fontWeight, v.lineHeight, w).h;
}

/**
 * SET ops applying the page-space affine `t` to each node of `roots` (top-most selected nodes; their
 * subtrees follow, being parent-relative). With a scale, children of containers are scaled too, so
 * the result matches the GPU preview. Lines transform their endpoints exactly; boxes scale their
 * size; mirrors flip the rotation (POC Scene.transformObjects semantics).
 */
export function transformOps(doc: DocCore, roots: readonly number[], t: Affine): Op[] {
  const ops: Op[] = [];
  const scale = t.sx !== 1 || t.sy !== 1;
  for (const h of roots) {
    const props = transformNode(doc, h, t);
    if (props.length) ops.push({ k: 2, id: doc.idOf(h), props } as Op);
    if (scale && isContainerKind(kindOf(doc, h))) scaleChildren(doc, h, Math.abs(t.sx), Math.abs(t.sy), ops);
  }
  return ops;
}

function changed(props: PropValue[], p: number, oldV: number, newV: number) {
  if (Math.abs(oldV - newV) > 1e-6) props.push({ p, v: newV });
}

function transformNode(doc: DocCore, h: number, t: Affine): PropValue[] {
  const c = doc.cols;
  const kind = kindOf(doc, h);
  const props: PropValue[] = [];
  const P = parentMatrix(doc, h);
  const prot = rotOf(P);
  const x = c.x[h];
  const y = c.y[h];
  const w = c.w[h];
  const hh = c.h[h];
  const r = c.rotation ? c.rotation[h] : 0;
  const pure = t.sx === 1 && t.sy === 1;
  if (kind === NodeKind.LINE || kind === NodeKind.ARROW) {
    const [x0, y0, x1, y1] = lineEnds(doc, h);
    const tx = (px: number) => t.ax + (px - t.ax) * t.sx + t.tx;
    const ty = (py: number) => t.ay + (py - t.ay) * t.sy + t.ty;
    for (const pv of lineProps(P, tx(x0), ty(y0), tx(x1), ty(y1), r + prot)) {
      const old = pv.p === Prop.X ? x : pv.p === Prop.Y ? y : pv.p === Prop.W ? w : r;
      changed(props, pv.p, old, pv.v as number);
    }
    return props;
  }
  const [cx, cy] = apply(P, x + w / 2, y + hh / 2);
  const ncx = t.ax + (cx - t.ax) * t.sx + t.tx;
  const ncy = t.ay + (cy - t.ay) * t.sy + t.ty;
  const nw = pure ? w : w * Math.abs(t.sx);
  let nh = pure ? hh : hh * Math.abs(t.sy);
  let rot = r + prot;
  if (t.sx < 0) rot = -rot;
  if (t.sy < 0) rot = SYM_KINDS.has(kind) ? -rot : Math.PI - rot;
  const nr = pure ? r : normAngle(rot - prot);
  if (kind === NodeKind.TEXT && !pure) {
    const v = doc.textView(h);
    if (v && v.textSizing !== TextSizing.FIXED) {
      const th = textHeight(doc, h, nw);
      if (th !== null) nh = th;
      if (v.textSizing === TextSizing.AUTO_WIDTH && Math.abs(nw - w) > 1e-6) props.push({ p: Prop.TEXT_SIZING, v: TextSizing.AUTO_HEIGHT });
    }
  }
  const [lx, ly] = applyInv(P, ncx, ncy);
  changed(props, Prop.X, x, lx - nw / 2);
  changed(props, Prop.Y, y, ly - nh / 2);
  changed(props, Prop.W, w, nw);
  changed(props, Prop.H, hh, nh);
  if (!pure) changed(props, Prop.ROTATION, r, nr);
  if (kind === NodeKind.PATH && !pure) {
    const pts = scaledPoints(doc, h, Math.abs(t.sx), Math.abs(t.sy), t.sx < 0, t.sy < 0, nw, nh);
    if (pts) props.push({ p: Prop.POINTS, v: pts });
  }
  return props;
}

function scaledPoints(doc: DocCore, h: number, ksx: number, ksy: number, flipX: boolean, flipY: boolean, nw: number, nh: number): Float32Array | null {
  const v = doc.pointsView(h);
  if (!v) return null;
  const out = new Float32Array(v.end - v.start);
  for (let i = 0; i < out.length; i += 2) {
    const px = v.data[v.start + i] * ksx;
    const py = v.data[v.start + i + 1] * ksy;
    out[i] = flipX ? nw - px : px;
    out[i + 1] = flipY ? nh - py : py;
  }
  return out;
}

/** Scales every descendant of container h in h's local axes (resize of frames and groups). */
function scaleChildren(doc: DocCore, h: number, ksx: number, ksy: number, ops: Op[]) {
  const c = doc.cols;
  for (let ch = doc.firstChild(h); ch >= 0; ch = c.nextSibling[ch]) {
    const kind = kindOf(doc, ch);
    const props: PropValue[] = [];
    if (kind === NodeKind.LINE || kind === NodeKind.ARROW) {
      const r = c.rotation ? c.rotation[ch] : 0;
      const cx = (c.x[ch] + c.w[ch] / 2) * ksx;
      const cy = (c.y[ch] + c.h[ch] / 2) * ksy;
      const dx = Math.cos(r) * c.w[ch] * ksx;
      const dy = Math.sin(r) * c.w[ch] * ksy;
      const len = Math.hypot(dx, dy);
      changed(props, Prop.X, c.x[ch], cx - len / 2);
      changed(props, Prop.Y, c.y[ch], cy);
      changed(props, Prop.W, c.w[ch], len);
      if (len > 0) changed(props, Prop.ROTATION, r, Math.atan2(dy, dx));
    } else {
      const nw = c.w[ch] * ksx;
      let nh = c.h[ch] * ksy;
      if (kind === NodeKind.TEXT) {
        const v = doc.textView(ch);
        if (v && v.textSizing !== TextSizing.FIXED) {
          const th = textHeight(doc, ch, nw);
          if (th !== null) nh = th;
          if (v.textSizing === TextSizing.AUTO_WIDTH && Math.abs(ksx - 1) > 1e-9) props.push({ p: Prop.TEXT_SIZING, v: TextSizing.AUTO_HEIGHT });
        }
      }
      changed(props, Prop.X, c.x[ch], c.x[ch] * ksx);
      changed(props, Prop.Y, c.y[ch], c.y[ch] * ksy);
      changed(props, Prop.W, c.w[ch], nw);
      changed(props, Prop.H, c.h[ch], nh);
      if (kind === NodeKind.PATH) {
        const pts = scaledPoints(doc, ch, ksx, ksy, false, false, nw, nh);
        if (pts) props.push({ p: Prop.POINTS, v: pts });
      }
    }
    if (props.length) ops.push({ k: 2, id: doc.idOf(ch), props } as Op);
    if (isContainerKind(kind)) scaleChildren(doc, ch, ksx, ksy, ops);
  }
}

// ---------------------------------------------------------------- text and box helpers

/** Wrapped text height at width w (and the widest line) with the shared metrics (ADR 0014). */
export function measureText(text: string, style: { fontSize: number; fontWeight: number; lineHeight: number }, w: number | null): { w: number; h: number } {
  return measurer.measure(text, style.fontSize, style.fontWeight, style.lineHeight, w);
}

/** Top-left (x, y) keeping the rotated top-left corner fixed when a box (rotation r) changes size. */
export function keepCorner(x: number, y: number, w: number, h: number, r: number, w2: number, h2: number): { x: number; y: number } {
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  const dx = (w2 - w) / 2;
  const dy = (h2 - h) / 2;
  // new center = old center + R * (dx, dy)
  const cx = x + w / 2 + cos * dx - sin * dy;
  const cy = y + h / 2 + sin * dx + cos * dy;
  return { x: cx - w2 / 2, y: cy - h2 / 2 };
}

// ---------------------------------------------------------------- bulk ops (ADR 0103)

/**
 * TRANSFORM ops translating `roots` (top-most nodes) by the page-space delta (dx, dy): one op per
 * distinct parent-local delta (nodes under unrotated parents share the page delta), ids ascending.
 */
export function translateOps(doc: DocCore, roots: readonly number[], dx: number, dy: number): Op[] {
  const byParent = new Map<number, string>();
  const groups = new Map<string, { dx: number; dy: number; ids: number[] }>();
  const parent = doc.cols.parent;
  for (const h of roots) {
    const p = parent[h];
    let key = byParent.get(p);
    if (key === undefined) {
      let ldx = dx;
      let ldy = dy;
      const r = worldRotation(doc, p);
      if (r !== 0) {
        const cos = Math.cos(r);
        const sin = Math.sin(r);
        ldx = cos * dx + sin * dy;
        ldy = -sin * dx + cos * dy;
      }
      key = `${ldx},${ldy}`;
      byParent.set(p, key);
      if (!groups.has(key)) groups.set(key, { dx: ldx, dy: ldy, ids: [] });
    }
    groups.get(key)!.ids.push(doc.idOf(h));
  }
  const ops: Op[] = [];
  for (const g of groups.values()) {
    if (g.dx === 0 && g.dy === 0) continue;
    const ids = Float64Array.from(g.ids).sort();
    ops.push({ k: OpKind.TRANSFORM, ids, dx: g.dx, dy: g.dy } as Op);
  }
  return ops;
}

const GEOM_PROPS = [Prop.X, Prop.Y, Prop.W, Prop.H, Prop.ROTATION] as const;

/**
 * Folds the geometry props (x, y, w, h, rotation) of SET ops into one SET_GEOMETRY (ids ascending; a
 * column is sent when any node changes it, filled with current values for the others); other props
 * (text sizing, points) stay as per-node SETs. Same result as applying `ops`, ~4 B per column per node.
 */
export function toBulkGeometry(doc: DocCore, ops: readonly Op[]): Op[] {
  const geo = new Map<number, Map<number, number>>();
  const rest: Op[] = [];
  const used = new Set<number>();
  for (const op of ops) {
    if (op.k !== OpKind.SET) {
      rest.push(op);
      continue;
    }
    const other: PropValue[] = [];
    for (const pv of op.props) {
      if ((GEOM_PROPS as readonly number[]).includes(pv.p) && typeof pv.v === 'number') {
        let m = geo.get(op.id);
        if (!m) geo.set(op.id, (m = new Map()));
        m.set(pv.p, pv.v);
        used.add(pv.p);
      } else other.push(pv);
    }
    if (other.length) rest.push({ k: OpKind.SET, id: op.id, props: other } as Op);
  }
  if (!geo.size) return rest;
  const ids = Float64Array.from(geo.keys()).sort();
  const n = ids.length;
  const c = doc.cols;
  const out: Record<string, unknown> = { k: OpKind.SET_GEOMETRY, ids };
  const cols: [number, string, (h: number) => number][] = [
    [Prop.X, 'x', (h) => c.x[h]],
    [Prop.Y, 'y', (h) => c.y[h]],
    [Prop.W, 'w', (h) => c.w[h]],
    [Prop.H, 'h', (h) => c.h[h]],
    [Prop.ROTATION, 'rotation', (h) => (c.rotation ? c.rotation[h] : 0)],
  ];
  for (const [p, name, cur] of cols) {
    if (!used.has(p)) continue;
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const v = geo.get(ids[i])!.get(p);
      a[i] = v !== undefined ? v : cur(doc.handleOf(ids[i]));
    }
    out[name] = a;
  }
  return [out as unknown as Op, ...rest];
}

// ---------------------------------------------------------------- reparenting

/**
 * Props moving node h under container `parent` (handle; 0 = page) with its page placement unchanged,
 * after an extra page-space translation (dx, dy): x/y (top-left of the unrotated box) and rotation in
 * the new parent's space. Paths keep their points (box-relative), containers carry their children.
 */
export function reparentPlacement(doc: DocCore, h: number, parent: number, dx = 0, dy = 0): PropValue[] {
  const c = doc.cols;
  const P = parentMatrix(doc, h);
  const Q = parent > 0 ? worldMatrix(doc, parent) : new Float64Array([1, 0, 0, 1, 0, 0]);
  const w = c.w[h];
  const hh = c.h[h];
  const [cx, cy] = apply(P, c.x[h] + w / 2, c.y[h] + hh / 2);
  const [lx, ly] = applyInv(Q, cx + dx, cy + dy);
  const r = c.rotation ? c.rotation[h] : 0;
  const props: PropValue[] = [
    { p: Prop.X, v: lx - w / 2 },
    { p: Prop.Y, v: ly - hh / 2 },
  ];
  const nr = normAngle(r + rotOf(P) - rotOf(Q));
  if (Math.abs(nr - r) > 1e-6) props.push({ p: Prop.ROTATION, v: nr });
  return props;
}

/** True when `a` is `h` or one of its ancestors. */
export function isAncestorOrSelf(doc: DocCore, a: number, h: number): boolean {
  for (let x = h; x > 0; x = doc.cols.parent[x]) if (x === a) return true;
  return a === 0;
}

/** Paint-order comparison of two live nodes (pre-order; ancestors first). */
export function comparePaintOrder(doc: DocCore, a: number, b: number): number {
  if (a === b) return 0;
  const pathOf = (h: number) => {
    const out: number[] = [];
    for (let x = h; x > 0; x = doc.cols.parent[x]) out.push(x);
    return out.reverse();
  };
  const pa = pathOf(a);
  const pb = pathOf(b);
  let i = 0;
  while (i < pa.length && i < pb.length && pa[i] === pb[i]) i++;
  if (i === pa.length) return -1; // a is an ancestor of b
  if (i === pb.length) return 1;
  const ka = doc.keyOf(doc.idOf(pa[i]));
  const kb = doc.keyOf(doc.idOf(pb[i]));
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/**
 * SET ops moving `nodes` (top-most, any parents) into `parent` (handle; 0 = page) as its top-most children,
 * in their current paint order, keeping their page placement after a page translation (dx, dy).
 */
export function reparentOps(doc: DocCore, nodes: readonly number[], parent: number, dx = 0, dy = 0, before: number = -1): Op[] {
  if (!nodes.length) return [];
  const sorted = nodes.slice().sort((a, b) => comparePaintOrder(doc, a, b));
  const moving = new Set(sorted);
  // neighbours in the target, skipping the moved nodes: insert below `before` (or on top when -1)
  const next = doc.cols.nextSibling;
  const prev = doc.cols.prevSibling;
  let hi = before;
  while (hi >= 0 && moving.has(hi)) hi = next[hi];
  let lo = hi >= 0 ? prev[hi] : doc.lastChild(parent);
  while (lo >= 0 && moving.has(lo)) lo = prev[lo];
  const keys = nKeysBetween(lo >= 0 ? doc.keyOf(doc.idOf(lo)) : null, hi >= 0 ? doc.keyOf(doc.idOf(hi)) : null, sorted.length);
  const pid = parent > 0 ? doc.idOf(parent) : ROOT_ID;
  const ops: Op[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const h = sorted[i];
    const props: PropValue[] = [{ p: Prop.PARENT_INDEX, v: { parent: pid, key: keys[i] } }];
    if (doc.cols.parent[h] !== parent || dx !== 0 || dy !== 0) props.push(...reparentPlacement(doc, h, parent, dx, dy));
    ops.push({ k: OpKind.SET, id: doc.idOf(h), props } as Op);
  }
  return ops;
}

// ---------------------------------------------------------------- z-order

export type ZMode = 'front' | 'back' | 'forward' | 'backward';

/**
 * PARENT_INDEX ops moving the selected nodes among their siblings. Only moved nodes get new keys:
 * each run of selected nodes between two unselected siblings (in the new order) gets keys spread
 * between those siblings' keys.
 */
export function zOrderOps(doc: DocCore, roots: readonly number[], mode: ZMode): Op[] {
  const byParent = new Map<number, Set<number>>();
  for (const h of roots) {
    const p = doc.cols.parent[h];
    if (p < 0) continue;
    let s = byParent.get(p);
    if (!s) byParent.set(p, (s = new Set()));
    s.add(h);
  }
  const ops: Op[] = [];
  const next = doc.cols.nextSibling;
  for (const [p, sel] of byParent) {
    const kids: number[] = [];
    for (let k = doc.firstChild(p); k >= 0; k = next[k]) kids.push(k);
    let order: number[];
    if (mode === 'front') order = [...kids.filter((k) => !sel.has(k)), ...kids.filter((k) => sel.has(k))];
    else if (mode === 'back') order = [...kids.filter((k) => sel.has(k)), ...kids.filter((k) => !sel.has(k))];
    else {
      order = kids.slice();
      if (mode === 'forward') {
        for (let i = order.length - 2; i >= 0; i--) if (sel.has(order[i]) && !sel.has(order[i + 1])) [order[i], order[i + 1]] = [order[i + 1], order[i]];
      } else {
        for (let i = 1; i < order.length; i++) if (sel.has(order[i]) && !sel.has(order[i - 1])) [order[i], order[i - 1]] = [order[i - 1], order[i]];
      }
    }
    if (order.every((k, i) => k === kids[i])) continue;
    const pid = doc.idOf(p);
    let i = 0;
    while (i < order.length) {
      if (!sel.has(order[i])) {
        i++;
        continue;
      }
      let j = i;
      while (j < order.length && sel.has(order[j])) j++;
      const lo = i > 0 ? doc.keyOf(doc.idOf(order[i - 1])) : null;
      const hi = j < order.length ? doc.keyOf(doc.idOf(order[j])) : null;
      const keys = nKeysBetween(lo, hi, j - i);
      for (let k = i; k < j; k++) ops.push({ k: 2, id: doc.idOf(order[k]), props: [{ p: Prop.PARENT_INDEX, v: { parent: pid, key: keys[k - i] } }] } as Op);
      i = j;
    }
  }
  return ops;
}

// ---------------------------------------------------------------- keys

const keyBuf = new Uint8Array(32);
function seqKey(i: number): string {
  const n = writeSequentialKey(i, keyBuf, 0);
  return String.fromCharCode(...keyBuf.subarray(0, n));
}

/** Smallest sequential-key index whose key sorts after `key` (append after existing children). */
export function seqKeyIndexAfter(key: string | null): number {
  if (key === null) return 0;
  let lo = 0;
  let hi = 2 ** 40;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (seqKey(mid) > key) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Key placing a new node on top of `parent`'s children. */
export function topKey(doc: DocCore, parent: NodeId): string {
  const last = doc.lastChild(doc.handleOf(parent));
  return doc.keyBetween(parent, last >= 0 ? doc.idOf(last) : null, null);
}

// ---------------------------------------------------------------- summaries (properties panel)

export interface Summary {
  count: number;
  /** Handle of the only selected node, or -1. */
  single: number;
  kinds: Set<number>;
  hasClosed: boolean;
  hasLine: boolean;
  hasRect: boolean;
  fill: number;
  fillMixed: boolean;
  stroke: number;
  strokeMixed: boolean;
  sw: number;
  swMixed: boolean;
  /** 0..255 */
  opacity: number;
  opacityMixed: boolean;
  radius: number;
  radiusMixed: boolean;
}

export function canHave(kind: number, prop: number): boolean {
  const info = PROP_INFO[prop as keyof typeof PROP_INFO];
  return !!info && maskHas(info.kinds, kind as never);
}

export function summarize(doc: DocCore, sel: ArrayLike<number>): Summary {
  const c = doc.cols;
  const r: Summary = {
    count: sel.length,
    single: sel.length === 1 ? sel[0] : -1,
    kinds: new Set(),
    hasClosed: false,
    hasLine: false,
    hasRect: false,
    fill: 0,
    fillMixed: false,
    stroke: 0,
    strokeMixed: false,
    sw: 0,
    swMixed: false,
    opacity: 255,
    opacityMixed: false,
    radius: 0,
    radiusMixed: false,
  };
  let first = true;
  let firstFill = true;
  let firstRect = true;
  for (let i = 0; i < sel.length; i++) {
    const h = sel[i];
    const kind = c.kindFlags[h] & KIND_MASK;
    r.kinds.add(kind);
    const si = c.strokeIdx ? c.strokeIdx[h] : 0;
    const stroke = c.strokeColor[si];
    const sw = c.strokeWidth[si];
    const op = c.opacity ? c.opacity[h] : 255;
    if (first) {
      r.stroke = stroke;
      r.sw = sw;
      r.opacity = op;
      first = false;
    } else {
      if (stroke !== r.stroke) r.strokeMixed = true;
      if (sw !== r.sw) r.swMixed = true;
      if (op !== r.opacity) r.opacityMixed = true;
    }
    if (kind === NodeKind.LINE || kind === NodeKind.ARROW || kind === NodeKind.PATH) r.hasLine = true;
    else r.hasClosed = true;
    if (canHave(kind, Prop.FILL)) {
      const fill = c.fillTable[c.fillIdx[h]];
      if (firstFill) {
        r.fill = fill;
        firstFill = false;
      } else if (fill !== r.fill) r.fillMixed = true;
    }
    if (kind === NodeKind.RECT || kind === NodeKind.FRAME) {
      r.hasRect = true;
      const ri = c.radiusIdx ? c.radiusIdx[h] : 0;
      const rad = c.radiusTable[ri];
      if (firstRect) {
        r.radius = rad;
        firstRect = false;
      } else if (rad !== r.radius) r.radiusMixed = true;
    }
  }
  return r;
}

export { ROOT_ID };
