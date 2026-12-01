// Move tool (V): click / shift-click selection, marquee, move drag (alt = duplicate), resize handles
// (shift = keep ratio, alt = from center) and line endpoint drags. Moves and resizes preview on the GPU
// (Editor.setXf: engine xf + presence `drag`) and commit SET ops on pointer-up; endpoint drags are
// gestures; an alt-drag duplicate is one gesture (CREATE_BULK + SET), so it is one undo step.

import { KIND_MASK, NodeKind, OpKind, Prop, type Gesture, type Op } from '@linorahq/shared';
import type { Affine, Box } from '@linorahq/engine';
import type { Editor } from '../editor.ts';
import * as G from '../geometry.ts';
import { DRAG_THRESHOLD, snap45 } from './shape.ts';
import type { DragHandler, DragOf, HandleId, ToolHandler } from './types.ts';

/**
 * Top-level nodes one move/resize may commit (one SET op each). Larger selections (5M shapes) need a
 * bulk transform op the protocol does not have yet; the preview still works, the commit is refused.
 */
export const MAX_TRANSFORM_ROOTS = 200_000;

export const HANDLE_CURSOR: Record<HandleId, string> = {
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
  p0: 'move',
  p1: 'move',
};

/** Selection handle under the screen point (move tool only). */
export function handleAt(ed: Editor, sx: number, sy: number): HandleId | null {
  const sel = ed.selection;
  if (!sel.length || ed.tool !== 'move' || ed.textEdit) return null;
  const cam = ed.cam;
  const line = ed.singleLine();
  if (line >= 0) {
    const [x0, y0, x1, y1] = G.lineEnds(ed.doc, line);
    if (Math.hypot(cam.toScreenX(x1) - sx, cam.toScreenY(y1) - sy) <= 7) return 'p1';
    if (Math.hypot(cam.toScreenX(x0) - sx, cam.toScreenY(y0) - sy) <= 7) return 'p0';
    return null;
  }
  const b = ed.engine.selectionBounds();
  if (!b) return null;
  const x0 = cam.toScreenX(b.minX);
  const y0 = cam.toScreenY(b.minY);
  const x1 = cam.toScreenX(b.maxX);
  const y1 = cam.toScreenY(b.maxY);
  const near = (x: number, y: number) => Math.abs(sx - x) <= 6 && Math.abs(sy - y) <= 6;
  if (near(x1, y1)) return 'se';
  if (near(x0, y0)) return 'nw';
  if (near(x1, y0)) return 'ne';
  if (near(x0, y1)) return 'sw';
  const inX = sx > x0 + 6 && sx < x1 - 6;
  const inY = sy > y0 + 6 && sy < y1 - 6;
  if (inY && Math.abs(sx - x0) <= 4) return 'w';
  if (inY && Math.abs(sx - x1) <= 4) return 'e';
  if (inX && Math.abs(sy - y0) <= 4) return 'n';
  if (inX && Math.abs(sy - y1) <= 4) return 's';
  return null;
}

/** Hover highlight and handle cursors while no button is down. */
export function updateHover(ed: Editor, sx: number, sy: number) {
  if (ed.tool !== 'move' || ed.spaceDown || ed.bench) {
    ed.setHover(-1);
    return;
  }
  const h = handleAt(ed, sx, sy);
  ed.canvas.style.cursor = h ? HANDLE_CURSOR[h] : 'default';
  if (h) {
    ed.setHover(-1);
    return;
  }
  ed.setHover(ed.engine.hitTest(ed.cam.toWorldX(sx), ed.cam.toWorldY(sy), 4 / ed.cam.zoom));
}

export const moveTool: ToolHandler = {
  cursor: 'default',
  down(ed, p) {
    const { sx, sy, wx, wy, e } = p;
    const h = handleAt(ed, sx, sy);
    if (h) {
      beginHandleDrag(ed, h);
      return;
    }
    // a frame name label selects (and drags) its frame; Figma: the background of a top-level frame with
    // layers does not select it (a marquee starts instead) unless the frame is already selected
    const label = ed.frames.labelAt(sx, sy);
    let hit = label >= 0 ? label : ed.engine.hitTest(wx, wy, 4 / ed.cam.zoom);
    if (label < 0 && hit > 0 && isScreenBackground(ed, hit)) hit = -1;
    if (hit >= 0) {
      if (e.shiftKey) {
        if (ed.isSelected(hit)) {
          ed.setSelection(Array.from(ed.selection).filter((x) => x !== hit));
          return;
        }
        ed.setSelection(appendId(ed.selection, hit));
      } else if (!ed.isSelected(hit)) {
        ed.setSelection([hit]);
        ed.revealLayer = hit;
      }
      ed.drag = { kind: 'pending', sx, sy, wx, wy, alt: e.altKey, hit };
      return;
    }
    const sb = ed.engine.selectionBounds();
    if (sb && ed.selection.length > 1 && wx >= sb.minX && wx <= sb.maxX && wy >= sb.minY && wy <= sb.maxY) {
      ed.drag = { kind: 'pending', sx, sy, wx, wy, alt: e.altKey, hit: -1 };
      return;
    }
    const base = e.shiftKey ? ed.selection.slice() : new Int32Array(0);
    if (!e.shiftKey) ed.setSelection([]);
    ed.drag = { kind: 'marquee', x0: wx, y0: wy, x1: wx, y1: wy, base, query: null };
  },
};

/** A top-level frame with children that is not selected (its background acts like empty canvas). */
function isScreenBackground(ed: Editor, h: number): boolean {
  const c = ed.doc.cols;
  return (c.kindFlags[h] & KIND_MASK) === NodeKind.FRAME && c.parent[h] === 0 && !ed.isSelected(h) && ed.doc.firstChild(h) >= 0;
}

export function appendId(sel: Int32Array, id: number): Int32Array {
  const out = new Int32Array(sel.length + 1);
  out.set(sel);
  out[sel.length] = id;
  return out;
}

// ---------------------------------------------------------------- move drag

function beginMove(ed: Editor, d: DragOf<'pending'>) {
  let gesture: Gesture | null = null;
  if (d.alt && ed.selection.length) {
    // alt-drag: duplicate in place, then move the copies (one undo step)
    gesture = ed.session.beginGesture();
    const roots = ed.commands.duplicateOps(0, 0);
    gesture.update(roots.ops);
    ed.engine.update(ed.doc);
    ed.setSelection(roots.handles());
  }
  const b0 = ed.engine.selectionBounds();
  if (!b0) {
    gesture?.cancel();
    ed.drag = null;
    return;
  }
  ed.drag = { kind: 'move', wx: d.wx, wy: d.wy, b0: { ...b0 }, gesture, target: -1 };
  ed.hover = -1;
}

/** Max top-level nodes a drop moves into another frame (bigger selections keep their parents). */
const MAX_REPARENT = 1000;

/**
 * Frame (or the page, 0) the dragged layers are dropped into: the deepest frame under the pointer that is
 * not part of the selection. -1 when the drop keeps every parent.
 */
export function dropTarget(ed: Editor, wx: number, wy: number): number {
  if (ed.selection.length > MAX_REPARENT * 4) return -1;
  return ed.frames.frameAt(wx, wy, (h) => ed.isSelected(h));
}

/** Top-level dragged nodes that change parent when dropped on `target` (groups keep their children). */
export function dropMovers(ed: Editor, roots: readonly number[], target: number): number[] {
  if (target < 0) return [];
  const doc = ed.doc;
  const c = doc.cols;
  const out: number[] = [];
  for (const h of roots) {
    const p = c.parent[h];
    if (p === target || (p > 0 && (c.kindFlags[p] & KIND_MASK) === NodeKind.GROUP) || G.isAncestorOrSelf(doc, h, target)) continue;
    out.push(h);
    if (out.length > MAX_REPARENT) return [];
  }
  return out;
}

function updateMove(ed: Editor, wx: number, wy: number, shift: boolean) {
  const d = ed.drag;
  if (!d || d.kind !== 'move') return;
  let dx = wx - d.wx;
  let dy = wy - d.wy;
  if (shift) {
    if (Math.abs(dx) > Math.abs(dy)) dy = 0;
    else dx = 0;
  }
  dx = Math.round(d.b0.minX + dx) - d.b0.minX;
  dy = Math.round(d.b0.minY + dy) - d.b0.minY;
  ed.setXf({ ax: 0, ay: 0, sx: 1, sy: 1, tx: dx, ty: dy });
}

/**
 * Ops applying a page-space affine to top-most nodes. With bulk ops (ADR 0103): a pure translation is
 * one TRANSFORM per distinct parent-local delta, a scale one SET_GEOMETRY (+ text sizing / points SETs);
 * otherwise one SET per touched node.
 */
export function transformCommitOps(ed: Editor, roots: readonly number[], xf: Affine): Op[] {
  if (!ed.bulkOps) return G.transformOps(ed.doc, roots, xf);
  if (xf.sx === 1 && xf.sy === 1) return G.translateOps(ed.doc, roots, xf.tx, xf.ty);
  return G.toBulkGeometry(ed.doc, G.transformOps(ed.doc, roots, xf));
}

/** Commits the preview transform as SET ops (inside `gesture` for alt-drag duplicates). */
function commitXf(ed: Editor, gesture: Gesture | null, label: string, target = -1) {
  const xf = ed.xf;
  ed.setXf(null);
  const identity = !xf || (xf.sx === 1 && xf.sy === 1 && xf.tx === 0 && xf.ty === 0);
  if (identity) {
    gesture?.end(label);
    return;
  }
  const roots = ed.topSelection();
  if (!ed.bulkOps && roots.length > MAX_TRANSFORM_ROOTS) {
    gesture?.cancel();
    ed.toast(`Too many layers to move at once (${roots.length.toLocaleString()} > ${MAX_TRANSFORM_ROOTS.toLocaleString()}); group them first`);
    return;
  }
  // a move dropped on another frame (or out of one onto the page) reparents the dragged layers
  const movers = target >= 0 && xf!.sx === 1 && xf!.sy === 1 ? dropMovers(ed, roots, target) : [];
  const moving = movers.length ? new Set(movers) : null;
  const stay = moving ? roots.filter((h) => !moving.has(h)) : roots;
  const ops = transformCommitOps(ed, stay, xf!);
  if (movers.length) ops.push(...G.reparentOps(ed.doc, movers, target, xf!.tx, xf!.ty));
  if (gesture) {
    gesture.update(ops);
    gesture.end(label);
  } else if (ops.length) ed.session.commit(ops, { label });
  ed.requestRender();
}

export const pendingDrag: DragHandler<DragOf<'pending'>> = {
  move(ed, d, p) {
    if (Math.hypot(p.sx - d.sx, p.sy - d.sy) < DRAG_THRESHOLD) return;
    beginMove(ed, d);
    updateMove(ed, p.wx, p.wy, p.shift);
    const m = ed.drag;
    if (m?.kind === 'move') m.target = dropTarget(ed, p.wx, p.wy);
  },
  up(ed, d, p) {
    // a plain click on a node inside a multi-selection narrows the selection to it
    if (!p.e.shiftKey && d.hit >= 0 && ed.selection.length > 1) ed.setSelection([d.hit]);
  },
};

export const moveDrag: DragHandler<DragOf<'move'>> = {
  move(ed, d, p) {
    updateMove(ed, p.wx, p.wy, p.shift);
    d.target = dropTarget(ed, p.wx, p.wy);
  },
  up(ed, d) {
    commitXf(ed, d.gesture, d.gesture ? 'Duplicate' : 'Move', d.target);
  },
  cancel(_ed, d) {
    d.gesture?.cancel();
  },
};

// ---------------------------------------------------------------- resize and endpoints

function beginHandleDrag(ed: Editor, h: HandleId) {
  if (h === 'p0' || h === 'p1') {
    const line = ed.singleLine();
    const [x0, y0, x1, y1] = G.lineEnds(ed.doc, line);
    ed.drag = {
      kind: 'endpoint',
      h: line,
      which: h === 'p0' ? 0 : 1,
      fx: h === 'p0' ? x1 : x0,
      fy: h === 'p0' ? y1 : y0,
      P: G.parentMatrix(ed.doc, line),
      gesture: ed.session.beginGesture(),
    };
    return;
  }
  const b0 = ed.engine.selectionBounds();
  if (!b0) return;
  const sel = ed.selection;
  const doc = ed.doc;
  if (sel.length === 1 && G.kindOf(doc, sel[0]) === NodeKind.FRAME && G.worldRotation(doc, sel[0]) === 0 && (!doc.cols.rotation || doc.cols.rotation[sel[0]] === 0)) {
    const f = sel[0];
    const P = G.parentMatrix(doc, f);
    // direct children keep their page position when the left / top edge moves (bounded work per move)
    let n = 0;
    for (let k = doc.firstChild(f); k >= 0 && n <= MAX_FRAME_KIDS; k = doc.cols.nextSibling[k]) n++;
    let kids: Float64Array | null = null;
    let kidXY: Float32Array | null = null;
    if (n > 0 && n <= MAX_FRAME_KIDS) {
      kids = new Float64Array(n);
      kidXY = new Float32Array(n * 2);
      let i = 0;
      for (let k = doc.firstChild(f); k >= 0; k = doc.cols.nextSibling[k], i++) {
        kids[i] = doc.idOf(k);
        kidXY[i * 2] = doc.cols.x[k];
        kidXY[i * 2 + 1] = doc.cols.y[k];
      }
    }
    ed.drag = { kind: 'frameresize', handle: h, b0: { ...b0 }, id: doc.idOf(f), ox: P[4], oy: P[5], kids, kidXY, gesture: ed.session.beginGesture() };
    return;
  }
  ed.drag = { kind: 'resize', handle: h, b0: { ...b0 } };
}

/** Direct children a frame resize keeps in place; above this they move with the frame's origin. */
const MAX_FRAME_KIDS = 2000;

/** New page box for a handle drag (shift = keep ratio, alt = from center), like the GPU resize. */
function resizedBox(b0: Box, h: HandleId, wx: number, wy: number, shift: boolean, alt: boolean): Box {
  const ix = h.includes('w') ? -1 : h.includes('e') ? 1 : 0;
  const iy = h.includes('n') ? -1 : h.includes('s') ? 1 : 0;
  const W = b0.maxX - b0.minX;
  const H = b0.maxY - b0.minY;
  const cx = (b0.minX + b0.maxX) / 2;
  const cy = (b0.minY + b0.maxY) / 2;
  let x0 = b0.minX;
  let x1 = b0.maxX;
  let y0 = b0.minY;
  let y1 = b0.maxY;
  const px = Math.round(wx);
  const py = Math.round(wy);
  if (ix > 0) x1 = alt ? cx + Math.max(0.5, px - cx) : Math.max(x0 + 1, px);
  if (ix < 0) x0 = alt ? cx - Math.max(0.5, cx - px) : Math.min(x1 - 1, px);
  if (iy > 0) y1 = alt ? cy + Math.max(0.5, py - cy) : Math.max(y0 + 1, py);
  if (iy < 0) y0 = alt ? cy - Math.max(0.5, cy - py) : Math.min(y1 - 1, py);
  if (alt && ix !== 0) [x0, x1] = [cx - (x1 - x0) / 2, cx + (x1 - x0) / 2];
  if (alt && iy !== 0) [y0, y1] = [cy - (y1 - y0) / 2, cy + (y1 - y0) / 2];
  if (shift && W > 0 && H > 0) {
    const s = ix !== 0 && iy !== 0 ? Math.max((x1 - x0) / W, (y1 - y0) / H) : ix !== 0 ? (x1 - x0) / W : (y1 - y0) / H;
    const nw = W * s;
    const nh = H * s;
    if (ix === 0 || alt) [x0, x1] = [cx - nw / 2, cx + nw / 2];
    else if (ix < 0) x0 = x1 - nw;
    else x1 = x0 + nw;
    if (iy === 0 || alt) [y0, y1] = [cy - nh / 2, cy + nh / 2];
    else if (iy < 0) y0 = y1 - nh;
    else y1 = y0 + nh;
  }
  return { minX: x0, minY: y0, maxX: x1, maxY: y1 };
}

export const frameResizeDrag: DragHandler<DragOf<'frameresize'>> = {
  move(ed, d, p) {
    const b = resizedBox(d.b0, d.handle, p.wx, p.wy, p.shift, p.alt);
    const x = b.minX - d.ox;
    const y = b.minY - d.oy;
    const ops: Op[] = [
      {
        k: OpKind.SET,
        id: d.id,
        props: [
          { p: Prop.X, v: x },
          { p: Prop.Y, v: y },
          { p: Prop.W, v: b.maxX - b.minX },
          { p: Prop.H, v: b.maxY - b.minY },
        ],
      },
    ];
    const dx = b.minX - d.b0.minX;
    const dy = b.minY - d.b0.minY;
    if (d.kids && d.kidXY) {
      for (let i = 0; i < d.kids.length; i++) ops.push({ k: OpKind.SET, id: d.kids[i], props: [{ p: Prop.X, v: d.kidXY[i * 2] - dx }, { p: Prop.Y, v: d.kidXY[i * 2 + 1] - dy }] });
    }
    d.gesture.update(ops);
    ed.requestRender();
  },
  up(_ed, d) {
    d.gesture.end('Resize');
  },
  cancel(_ed, d) {
    d.gesture.cancel();
  },
};

export const resizeDrag: DragHandler<DragOf<'resize'>> = {
  move(ed, d, p) {
    const { wx, wy, shift, alt } = p;
    const b0 = d.b0;
    const h = d.handle;
    const W = b0.maxX - b0.minX;
    const H = b0.maxY - b0.minY;
    const cx = (b0.minX + b0.maxX) / 2;
    const cy = (b0.minY + b0.maxY) / 2;
    const ix = h.includes('w') ? -1 : h.includes('e') ? 1 : 0;
    const iy = h.includes('n') ? -1 : h.includes('s') ? 1 : 0;
    let ax = alt ? cx : ix < 0 ? b0.maxX : b0.minX;
    let ay = alt ? cy : iy < 0 ? b0.maxY : b0.minY;
    let sx = 1;
    let sy = 1;
    if (ix !== 0 && W > 1e-6) {
      const e0 = ix > 0 ? b0.maxX : b0.minX;
      sx = (Math.round(wx) - ax) / (e0 - ax);
      if (Math.abs(sx * W) < 1) sx = (sx < 0 ? -1 : 1) / W;
    }
    if (iy !== 0 && H > 1e-6) {
      const e0 = iy > 0 ? b0.maxY : b0.minY;
      sy = (Math.round(wy) - ay) / (e0 - ay);
      if (Math.abs(sy * H) < 1) sy = (sy < 0 ? -1 : 1) / H;
    }
    if (shift) {
      if (ix !== 0 && iy !== 0) {
        const s = Math.max(Math.abs(sx), Math.abs(sy));
        sx = Math.sign(sx) * s;
        sy = Math.sign(sy) * s;
      } else if (ix !== 0) {
        sy = Math.abs(sx);
        ay = cy;
      } else if (iy !== 0) {
        sx = Math.abs(sy);
        ax = cx;
      }
    }
    ed.setXf({ ax, ay, sx, sy, tx: 0, ty: 0 });
  },
  up(ed) {
    commitXf(ed, null, 'Resize');
  },
};

export const endpointDrag: DragHandler<DragOf<'endpoint'>> = {
  move(ed, d, p) {
    let px = Math.round(p.wx);
    let py = Math.round(p.wy);
    if (p.shift) [px, py] = snap45(d.fx, d.fy, px, py);
    const props = d.which === 0 ? G.lineProps(d.P, px, py, d.fx, d.fy) : G.lineProps(d.P, d.fx, d.fy, px, py);
    d.gesture.update([{ k: OpKind.SET, id: ed.doc.idOf(d.h), props }]);
    ed.requestRender();
  },
  up(_ed, d) {
    d.gesture.end('Edit line');
  },
  cancel(_ed, d) {
    d.gesture.cancel();
  },
};

// ---------------------------------------------------------------- marquee

/**
 * Figma's marquee rule for frames: a frame is selected only when the marquee encloses it completely
 * (then its layers are not selected separately); otherwise its layers the marquee touches are. One
 * kind check per result; the ancestor walk runs only when an enclosed frame was found. `found`: the
 * frames among `ids` when the caller knows them (RectQuery.frameHandles), saving a pass over `ids`.
 */
export function filterMarquee(ed: Editor, ids: Int32Array, x0: number, y0: number, x1: number, y1: number, found: Int32Array | null = null): Int32Array {
  const doc = ed.doc;
  const c = doc.cols;
  const cand = found ?? ids;
  let frames: Set<number> | null = null;
  let dropped = false;
  for (let i = 0; i < cand.length; i++) {
    const h = cand[i];
    if ((c.kindFlags[h] & KIND_MASK) !== NodeKind.FRAME) continue;
    const b = doc.bounds(doc.idOf(h), 'page');
    if (b && b.x >= x0 && b.y >= y0 && b.x + b.w <= x1 && b.y + b.h <= y1) (frames ??= new Set()).add(h);
    else dropped = true;
  }
  if (!frames && !dropped) return ids;
  const out = new Int32Array(ids.length);
  let k = 0;
  outer: for (let i = 0; i < ids.length; i++) {
    const h = ids[i];
    if ((c.kindFlags[h] & KIND_MASK) === NodeKind.FRAME && !frames?.has(h)) continue;
    if (frames) for (let a = c.parent[h]; a > 0; a = c.parent[a]) if (frames.has(a)) continue outer;
    out[k++] = h;
  }
  return out.subarray(0, k);
}

export const marqueeDrag: DragHandler<DragOf<'marquee'>> = {
  move(ed, d, p) {
    d.x1 = p.wx;
    d.y1 = p.wy;
    const mx0 = Math.min(d.x0, d.x1);
    const my0 = Math.min(d.y0, d.y1);
    const mx1 = Math.max(d.x0, d.x1);
    const my1 = Math.max(d.y0, d.y1);
    // per move, only the chunks the rect's change reached are re-derived (RectQuery); the frame rule only
    // applies when the marquee meets a frame
    const q = (d.query ??= ed.engine.rectQuery());
    const found = q.update(mx0, my0, mx1, my1);
    const ids = q.frames > 0 ? filterMarquee(ed, found, mx0, my0, mx1, my1, q.frameHandles()) : found;
    if (d.base.length) {
      const all = new Int32Array(d.base.length + ids.length);
      all.set(d.base);
      all.set(ids, d.base.length);
      ed.setSelection(all);
    } else {
      ed.setSelection(ids);
    }
  },
  cancel(ed, d, escape) {
    if (escape) ed.setSelection(d.base);
  },
};
