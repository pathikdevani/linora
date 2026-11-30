// Shape and frame tools: rect, ellipse, polygon (triangle), star, line, arrow, frame. A draw is one Gesture:
// CREATE on pointer-down, SET x/y/w/h (lines: x/y/w/rotation) while dragging, a 100x100 default on a plain
// click (lines: 100 long), so the whole draw is one undo step and Escape cancels it. The new layer goes
// into the frame under the start point (frames.ts frameAt), in that frame's coordinate space; on the page
// root (no frame) the numbers are exactly the page-space ones.
//
// Frames (F / A) are drawn white with clip content on (Figma's defaults), named "Frame N", and adopt the
// layers of their parent they enclose completely when the draw ends (same gesture, same undo step).

import { NodeKind, OpKind, Prop, ROOT_ID, type NodeId, type Op, type PropValue } from '@linorahq/shared';
import { rgba } from '../color.ts';
import type { Editor } from '../editor.ts';
import * as G from '../geometry.ts';
import type { DragHandler, DragOf, PointerInput, Tool, ToolHandler } from './types.ts';

export const DEFAULT_FILL = rgba(217, 217, 217);
export const BLACK = rgba(0, 0, 0);
export const FRAME_FILL = rgba(255, 255, 255);
export const DRAG_THRESHOLD = 3;
/** Frames adopt enclosed layers only when the candidate count stays small (5M-shape pages). */
const ADOPT_MAX_CANDIDATES = 20_000;

export const SHAPE_KIND: Partial<Record<Tool, number>> = {
  rect: NodeKind.RECT,
  ellipse: NodeKind.ELLIPSE,
  line: NodeKind.LINE,
  arrow: NodeKind.ARROW,
  triangle: NodeKind.POLYGON,
  star: NodeKind.STAR,
  frame: NodeKind.FRAME,
};

export const ID_PROPS = (x: number, y: number, w: number, h: number): PropValue[] => [
  { p: Prop.X, v: x },
  { p: Prop.Y, v: y },
  { p: Prop.W, v: w },
  { p: Prop.H, v: h },
];

const IDENTITY = () => new Float64Array([1, 0, 0, 1, 0, 0]);

export function snap45(fx: number, fy: number, x: number, y: number): [number, number] {
  const len = Math.hypot(x - fx, y - fy);
  const a = Math.round(Math.atan2(y - fy, x - fx) / (Math.PI / 4)) * (Math.PI / 4);
  return [fx + Math.cos(a) * len, fy + Math.sin(a) * len];
}

/** Container a new layer drawn at the page point goes into: its handle, id and page matrix. */
export function parentAt(ed: Editor, wx: number, wy: number): { h: number; id: NodeId; M: Float64Array } {
  const h = ed.frames.frameAt(wx, wy);
  return h > 0 ? { h, id: ed.doc.idOf(h), M: G.worldMatrix(ed.doc, h) } : { h: 0, id: ROOT_ID, M: IDENTITY() };
}

function isIdentity(M: Float64Array): boolean {
  return M[0] === 1 && M[1] === 0 && M[2] === 0 && M[3] === 1 && M[4] === 0 && M[5] === 0;
}

/** Page point -> parent space (exact page numbers on the root). */
export function local(M: Float64Array, x: number, y: number): [number, number] {
  return isIdentity(M) ? [x, y] : G.applyInv(M, x, y);
}

function frameName(ed: Editor): string {
  return `Frame ${ed.frames.topLevel().n + 1}`;
}

function beginDraw(ed: Editor, kind: number, p: PointerInput) {
  const parent = parentAt(ed, p.wx, p.wy);
  const [lx, ly] = local(parent.M, p.wx, p.wy);
  const x0 = Math.round(lx);
  const y0 = Math.round(ly);
  const id = ed.session.newId();
  const line = kind === NodeKind.LINE || kind === NodeKind.ARROW;
  let props: PropValue[];
  if (line) {
    // lineProps takes page-space endpoints and the parent's page matrix
    const [px, py] = isIdentity(parent.M) ? [x0, y0] : G.apply(parent.M, x0, y0);
    props = [...G.lineProps(parent.M, px, py, px, py), { p: Prop.STROKE, v: BLACK }, { p: Prop.STROKE_WIDTH, v: 2 }];
  } else if (kind === NodeKind.FRAME) {
    props = [...ID_PROPS(x0, y0, 0, 0), { p: Prop.FILL, v: FRAME_FILL }, { p: Prop.CLIP_CONTENT, v: true }, { p: Prop.NAME, v: frameName(ed) }];
  } else {
    props = [...ID_PROPS(x0, y0, 0, 0), { p: Prop.FILL, v: DEFAULT_FILL }, { p: Prop.STROKE, v: BLACK }]; // POC default style: black stroke, width 0
  }
  const gesture = ed.session.beginGesture();
  gesture.update([{ k: OpKind.CREATE, id, kind: kind as never, parent: parent.id, key: G.topKey(ed.doc, parent.id), props }]);
  const h = ed.doc.handleOf(id);
  if (h < 0) {
    gesture.cancel();
    ed.toast('Could not create the layer');
    return;
  }
  ed.engine.update(ed.doc);
  ed.setSelection([h]);
  ed.drag = { kind: 'draw', id, type: kind, x0, y0, sx: p.sx, sy: p.sy, moved: false, gesture, M: parent.M };
}

/** One handler per shape tool (the kind comes from the tool id). */
export function shapeTool(tool: Tool): ToolHandler {
  const kind = SHAPE_KIND[tool]!;
  return { cursor: 'crosshair', down: (ed, p) => beginDraw(ed, kind, p) };
}

/**
 * SET ops moving the layers of the new frame's parent that lie completely inside it into the frame
 * (keeping their page placement and paint order). Uses the engine's rect query for candidates.
 */
function adoptOps(ed: Editor, frame: NodeId): Op[] {
  const doc = ed.doc;
  const fh = doc.handleOf(frame);
  if (fh < 0) return [];
  const parent = doc.cols.parent[fh];
  const fb = doc.bounds(frame, 'page');
  if (!fb || fb.w <= 0 || fb.h <= 0) return [];
  ed.engine.update(doc);
  const cand = ed.engine.queryRect(fb.x, fb.y, fb.x + fb.w, fb.y + fb.h);
  if (cand.length > ADOPT_MAX_CANDIDATES) return [];
  const pc = doc.cols.parent;
  const kids = new Set<number>();
  for (let i = 0; i < cand.length; i++) {
    let a = cand[i];
    while (a > 0 && pc[a] !== parent) a = pc[a];
    if (a > 0 && a !== fh) kids.add(a);
  }
  const inside: number[] = [];
  for (const a of kids) {
    const b = doc.bounds(doc.idOf(a), 'page');
    if (b && b.x >= fb.x && b.y >= fb.y && b.x + b.w <= fb.x + fb.w && b.y + b.h <= fb.y + fb.h) inside.push(a);
  }
  return G.reparentOps(doc, inside, fh);
}

export const drawDrag: DragHandler<DragOf<'draw'>> = {
  move(ed, d, p) {
    if (!d.moved && Math.hypot(p.sx - d.sx, p.sy - d.sy) < DRAG_THRESHOLD) return;
    d.moved = true;
    const [lx, ly] = local(d.M, p.wx, p.wy);
    let x1 = Math.round(lx);
    let y1 = Math.round(ly);
    let props: PropValue[];
    if (d.type === NodeKind.LINE || d.type === NodeKind.ARROW) {
      if (p.shift) [x1, y1] = snap45(d.x0, d.y0, x1, y1);
      const page = (x: number, y: number) => (isIdentity(d.M) ? [x, y] : G.apply(d.M, x, y));
      const [ax, ay] = p.alt ? page(2 * d.x0 - x1, 2 * d.y0 - y1) : page(d.x0, d.y0);
      const [bx, by] = page(x1, y1);
      props = G.lineProps(d.M, ax, ay, bx, by);
    } else {
      let dx = x1 - d.x0;
      let dy = y1 - d.y0;
      if (p.shift) {
        const m = Math.max(Math.abs(dx), Math.abs(dy));
        dx = (dx < 0 ? -1 : 1) * m;
        dy = (dy < 0 ? -1 : 1) * m;
      }
      props = p.alt
        ? ID_PROPS(d.x0 - Math.abs(dx), d.y0 - Math.abs(dy), Math.abs(dx) * 2, Math.abs(dy) * 2)
        : ID_PROPS(Math.min(d.x0, d.x0 + dx), Math.min(d.y0, d.y0 + dy), Math.abs(dx), Math.abs(dy));
    }
    d.gesture.update([{ k: OpKind.SET, id: d.id, props }]);
    ed.requestRender();
  },
  up(ed, d) {
    if (!d.moved) {
      // click without drag: Figma-style 100x100 default
      let props: PropValue[];
      if (d.type === NodeKind.LINE || d.type === NodeKind.ARROW) {
        const [ax, ay] = isIdentity(d.M) ? [d.x0, d.y0] : G.apply(d.M, d.x0, d.y0);
        const [bx, by] = isIdentity(d.M) ? [d.x0 + 100, d.y0] : G.apply(d.M, d.x0 + 100, d.y0);
        props = G.lineProps(d.M, ax, ay, bx, by);
      } else props = ID_PROPS(d.x0, d.y0, 100, 100);
      d.gesture.update([{ k: OpKind.SET, id: d.id, props }]);
    }
    if (d.type === NodeKind.FRAME) {
      const ops = adoptOps(ed, d.id);
      if (ops.length) d.gesture.update(ops);
    }
    d.gesture.end(d.type === NodeKind.FRAME ? 'Frame' : 'Draw');
    ed.setTool('move');
  },
  cancel(ed, d, escape) {
    d.gesture.cancel();
    if (escape) ed.setSelection([]);
  },
};
