// Pencil: one Gesture per stroke (CREATE PATH, then SET x/y/w/h + points as the stroke grows; the
// session sends the latest value per frame). Points are page-space while drawing and stored relative
// to the box top-left. Strokes under two points are cancelled.

import { NodeKind, OpKind, Prop } from '@linorahq/shared';
import type { Editor } from '../editor.ts';
import * as G from '../geometry.ts';
import { BLACK, ID_PROPS, local, parentAt } from './shape.ts';
import type { DragHandler, DragOf, ToolHandler } from './types.ts';

export const pencilTool: ToolHandler = {
  cursor: 'crosshair',
  down(ed, p) {
    const sw = Math.max(0.05, Math.round((2 / ed.cam.zoom) * 100) / 100);
    const parent = parentAt(ed, p.wx, p.wy);
    const [lx, ly] = local(parent.M, p.wx, p.wy);
    const id = ed.session.newId();
    const gesture = ed.session.beginGesture();
    gesture.update([
      {
        k: OpKind.CREATE,
        id,
        kind: NodeKind.PATH,
        parent: parent.id,
        key: G.topKey(ed.doc, parent.id),
        props: [...ID_PROPS(lx, ly, 0, 0), { p: Prop.POINTS, v: new Float32Array([0, 0]) }, { p: Prop.STROKE, v: BLACK }, { p: Prop.STROKE_WIDTH, v: sw }],
      },
    ]);
    ed.setSelection([]);
    // points are kept in the parent's space (page space on the root)
    ed.drag = { kind: 'pencil', id, pts: [lx, ly], sw, gesture, M: parent.M };
    ed.requestRender();
  },
};

function pencilTo(ed: Editor, d: DragOf<'pencil'>, px: number, py: number) {
  const [wx, wy] = local(d.M, px, py);
  const n = d.pts.length;
  if (Math.hypot(wx - d.pts[n - 2], wy - d.pts[n - 1]) * ed.cam.zoom < 2) return;
  d.pts.push(wx, wy);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < d.pts.length; i += 2) {
    minX = Math.min(minX, d.pts[i]);
    maxX = Math.max(maxX, d.pts[i]);
    minY = Math.min(minY, d.pts[i + 1]);
    maxY = Math.max(maxY, d.pts[i + 1]);
  }
  const rel = new Float32Array(d.pts.length);
  for (let i = 0; i < d.pts.length; i += 2) {
    rel[i] = d.pts[i] - minX;
    rel[i + 1] = d.pts[i + 1] - minY;
  }
  d.gesture.update([{ k: OpKind.SET, id: d.id, props: [...ID_PROPS(minX, minY, maxX - minX, maxY - minY), { p: Prop.POINTS, v: rel }] }]);
  ed.requestRender();
}

export const pencilDrag: DragHandler<DragOf<'pencil'>> = {
  move(ed, d, p) {
    const evs = typeof p.e.getCoalescedEvents === 'function' ? p.e.getCoalescedEvents() : [];
    const r = ed.stageRect;
    for (const ce of evs.length ? evs : [p.e]) pencilTo(ed, d, ed.cam.toWorldX(ce.clientX - r.left), ed.cam.toWorldY(ce.clientY - r.top));
  },
  up(_ed, d) {
    if (d.pts.length < 4) d.gesture.cancel();
    else d.gesture.end('Draw');
  },
  cancel(ed, d, escape) {
    d.gesture.cancel();
    if (escape) ed.setSelection([]);
  },
};
