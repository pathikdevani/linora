// Editor commands (editor.md tool map): undo/redo, select all, delete, duplicate, clipboard, nudge,
// z-order and the properties panel's bounds / rotation / style edits. Each one turns the selection into
// ops on the session: `commit` for one-shot edits, one Gesture for live edits (color picker drags), so
// every user action is one undo step.

import { KIND_MASK, NodeKind, OpKind, Prop, ROOT_ID, TextSizing, type DocCore, type Gesture, type NodeId, type Op, type PropValue } from '@linorahq/shared';
import { blockRoots, createDoc } from '@linorahq/doc';
import type { Affine } from '@linorahq/engine';
import type { Editor } from './editor.ts';
import * as G from './geometry.ts';
import { MAX_TRANSFORM_ROOTS, transformCommitOps } from './tools/move.ts';
import { FRAME_FILL } from './tools/shape.ts';
import { boxProps, textStyleOf } from './tools/text.ts';

/** Frame presets of the properties panel (frame tool active, or a frame selected). */
export const FRAME_PRESETS: readonly { group: 'Phone' | 'Tablet' | 'Desktop'; name: string; w: number; h: number }[] = [
  { group: 'Phone', name: 'iPhone 16', w: 393, h: 852 },
  { group: 'Phone', name: 'iPhone SE', w: 375, h: 667 },
  { group: 'Phone', name: 'Android Compact', w: 412, h: 917 },
  { group: 'Tablet', name: 'iPad mini', w: 744, h: 1133 },
  { group: 'Tablet', name: 'iPad Pro 11"', w: 834, h: 1194 },
  { group: 'Desktop', name: 'Desktop', w: 1440, h: 1024 },
  { group: 'Desktop', name: 'MacBook Air', w: 1280, h: 832 },
];

/** Text props the properties panel edits (each re-measures the box per ADR 0014). */
export type TextPropId = typeof Prop.FONT_SIZE | typeof Prop.FONT_WEIGHT | typeof Prop.LINE_HEIGHT | typeof Prop.TEXT_ALIGN | typeof Prop.TEXT_SIZING;

export class Commands {
  private readonly ed: Editor;
  /** Copied subtrees, kept in a private doc so every paste gets fresh ids. */
  private clip: { doc: DocCore; roots: NodeId[]; sources: Set<NodeId> } | null = null;
  private pasteN = 0;
  private styleGesture: { prop: number; gesture: Gesture; selV: number } | null = null;

  constructor(ed: Editor) {
    this.ed = ed;
  }

  // ---------------------------------------------------------------- history

  undo() {
    const ed = this.ed;
    ed.endTextEdit();
    if (ed.drag) return;
    this.endStyleGesture();
    const r = ed.session.undo();
    if (r) this.selectIds(r.ids);
  }

  redo() {
    const ed = this.ed;
    ed.endTextEdit();
    if (ed.drag) return;
    this.endStyleGesture();
    const r = ed.session.redo();
    if (r) this.selectIds(r.ids);
  }

  selectIds(ids: readonly NodeId[]) {
    const ed = this.ed;
    const doc = ed.doc;
    const hs: number[] = [];
    for (const id of ids) {
      const h = doc.handleOf(id);
      if (h > 0) hs.push(h);
    }
    ed.engine.update(doc);
    ed.setSelection(hs);
  }

  // ---------------------------------------------------------------- selection, delete, duplicate, clipboard

  /** Children of the page root (Figma's select-all). */
  selectAll() {
    const doc = this.ed.doc;
    const out: number[] = [];
    for (let h = doc.firstChild(0); h >= 0; h = doc.cols.nextSibling[h]) out.push(h);
    this.ed.setSelection(out);
  }

  deleteSelection() {
    const ed = this.ed;
    const roots = ed.topSelection();
    if (!roots.length) return;
    const doc = ed.doc;
    ed.session.commit([{ k: OpKind.DELETE, ids: roots.map((h) => doc.idOf(h)) }], { label: 'Delete' });
    ed.setSelection([]);
  }

  /** CREATE_BULK ops copying the top-most selected nodes on top of their parents, offset by (dx, dy). */
  duplicateOps(dx: number, dy: number): { ops: Op[]; handles: () => number[] } {
    const ed = this.ed;
    const doc = ed.doc;
    const byParent = new Map<number, NodeId[]>();
    for (const h of ed.topSelection()) {
      const p = doc.cols.parent[h];
      let a = byParent.get(p);
      if (!a) byParent.set(p, (a = []));
      a.push(doc.idOf(h));
    }
    const ops: Op[] = [];
    const roots: NodeId[] = [];
    for (const [p, ids] of byParent) {
      const pid = doc.idOf(p);
      const last = doc.lastChild(p);
      const block = doc.encodeSubtrees(ids, { parent: pid, afterKey: last >= 0 ? doc.keyOf(doc.idOf(last)) : null, newId: () => ed.session.newId(), dx, dy });
      ops.push({ k: OpKind.CREATE_BULK, block });
      roots.push(...blockRoots(block));
    }
    return { ops, handles: () => roots.map((id) => ed.doc.handleOf(id)).filter((h) => h > 0) };
  }

  duplicate() {
    const ed = this.ed;
    if (!ed.selection.length) return;
    const d = this.duplicateOps(10, 10);
    ed.session.commit(d.ops, { label: 'Duplicate' });
    ed.engine.update(ed.doc);
    ed.setSelection(d.handles());
  }

  copy() {
    const ed = this.ed;
    const roots = ed.topSelection();
    if (!roots.length) return;
    const doc = ed.doc;
    // private doc with the subtrees re-rooted at its page root in page coordinates
    const clip = createDoc('clipboard', { trackChanges: false });
    let counter = 1;
    const clipRoots: NodeId[] = [];
    for (const h of roots) {
      const P = G.parentMatrix(doc, h);
      const block = doc.encodeSubtrees([doc.idOf(h)], { parent: ROOT_ID, afterKey: null, newId: () => counter++, dx: P[4], dy: P[5] });
      clip.apply([{ k: OpKind.CREATE_BULK, block }], { origin: 'sequenced', client: 0 });
      clipRoots.push(...blockRoots(block));
    }
    this.clip = { doc: clip, roots: clipRoots, sources: new Set(roots.map((h) => doc.idOf(h))) };
    this.pasteN = 0;
    ed.toast(`Copied ${roots.length.toLocaleString()} layer${roots.length > 1 ? 's' : ''}`);
  }

  cut() {
    this.copy();
    this.deleteSelection();
  }

  paste() {
    const ed = this.ed;
    if (!this.clip) return;
    this.pasteN++;
    const doc = ed.doc;
    // Figma: with one page-aligned frame selected (not one of the copied layers or inside them), paste
    // into it, at the copied page position relative to the frame's origin
    const target = this.pasteTarget();
    const parent = target > 0 ? doc.idOf(target) : ROOT_ID;
    const M = target > 0 ? G.worldMatrix(doc, target) : null;
    const last = doc.lastChild(target > 0 ? target : 0);
    const clip = this.clip.doc;
    // encodeSubtrees checks the target parent in the clipboard doc: stand in an empty container there
    const stand = target > 0 && !clip.has(parent);
    if (stand) clip.apply([{ k: OpKind.CREATE, id: parent, kind: NodeKind.FRAME, parent: ROOT_ID, key: clip.keyBetween(ROOT_ID, null, null), props: [] }], { origin: 'sequenced', client: 0 });
    let block: Uint8Array;
    try {
      block = clip.encodeSubtrees(this.clip.roots, {
        parent,
        afterKey: last >= 0 ? doc.keyOf(doc.idOf(last)) : null,
        newId: () => ed.session.newId(),
        dx: 10 * this.pasteN - (M ? M[4] : 0),
        dy: 10 * this.pasteN - (M ? M[5] : 0),
      });
    } finally {
      if (stand) clip.apply([{ k: OpKind.DELETE, ids: [parent] }], { origin: 'sequenced', client: 0 });
    }
    const res = ed.session.commit([{ k: OpKind.CREATE_BULK, block }], { label: 'Paste' });
    if (res.rejected.length) return ed.toast('Paste failed');
    this.selectIds(blockRoots(block));
  }

  /** The selected frame a paste goes into, or 0 (page). */
  private pasteTarget(): number {
    const ed = this.ed;
    const sel = ed.selection;
    if (sel.length !== 1 || !this.clip) return 0;
    const doc = ed.doc;
    const f = sel[0];
    if (G.kindOf(doc, f) !== NodeKind.FRAME || G.worldRotation(doc, f) !== 0) return 0;
    for (let a = f; a > 0; a = doc.cols.parent[a]) if (this.clip.sources.has(doc.idOf(a))) return 0;
    return f;
  }

  /** Drops the clipboard (clear canvas). */
  clearClipboard() {
    this.clip = null;
  }

  // ---------------------------------------------------------------- transforms and order

  translateSelection(dx: number, dy: number, label: string) {
    if (!this.ed.selection.length || (dx === 0 && dy === 0)) return;
    this.applyTransform({ ax: 0, ay: 0, sx: 1, sy: 1, tx: dx, ty: dy }, label);
  }

  applyTransform(t: Affine, label: string) {
    const ed = this.ed;
    const roots = ed.topSelection();
    if (!ed.bulkOps && roots.length > MAX_TRANSFORM_ROOTS) return ed.toast(`Too many layers (${roots.length.toLocaleString()} > ${MAX_TRANSFORM_ROOTS.toLocaleString()})`);
    const ops = transformCommitOps(ed, roots, t);
    if (ops.length) ed.session.commit(ops, { label });
    ed.requestRender();
  }

  zOrder(mode: G.ZMode) {
    const ed = this.ed;
    const roots = ed.topSelection();
    if (!roots.length) return;
    const ops = G.zOrderOps(ed.doc, roots, mode);
    if (ops.length) ed.session.commit(ops, { label: 'Reorder' });
    ed.requestRender();
  }

  // ---------------------------------------------------------------- properties panel

  setBoundsField(field: 'x' | 'y' | 'w' | 'h', v: number) {
    const ed = this.ed;
    const sel = ed.selection;
    const b = ed.engine.selectionBounds();
    if (!sel.length || !b || !isFinite(v)) return;
    const doc = ed.doc;
    const single = sel.length === 1 ? sel[0] : -1;
    const kind = single >= 0 ? doc.cols.kindFlags[single] & KIND_MASK : -1;
    if (kind === NodeKind.TEXT && (field === 'w' || field === 'h')) return this.setTextBoxSize(single, field, Math.max(0, v));
    // frames resize their box only (children keep their positions); groups scale their children below
    if ((field === 'w' || field === 'h') && single >= 0 && kind !== NodeKind.LINE && kind !== NodeKind.ARROW && kind !== NodeKind.PATH && kind !== NodeKind.GROUP && kind !== NodeKind.PAGE) {
      const c = doc.cols;
      const val = Math.max(0, v);
      const axis = field === 'w' ? 0 : 1;
      const props: PropValue[] = [{ p: axis ? Prop.H : Prop.W, v: val }];
      const r = c.rotation ? c.rotation[single] : 0;
      if (r !== 0) {
        // keep the center (rotation is about it): shift the top-left by half the change
        const old = axis ? c.h[single] : c.w[single];
        props.push({ p: axis ? Prop.Y : Prop.X, v: (axis ? c.y[single] : c.x[single]) - (val - old) / 2 });
      }
      ed.session.commit([{ k: OpKind.SET, id: doc.idOf(single), props }], { label: 'Resize' });
      ed.requestRender();
      return;
    }
    if (field === 'x') return this.translateSelection(v - b.minX, 0, 'Move');
    if (field === 'y') return this.translateSelection(0, v - b.minY, 'Move');
    const size = field === 'w' ? b.maxX - b.minX : b.maxY - b.minY;
    if (size <= 1e-9) return;
    const s = Math.max(v, 0.01) / size;
    this.applyTransform({ ax: b.minX, ay: b.minY, sx: field === 'w' ? s : 1, sy: field === 'h' ? s : 1, tx: 0, ty: 0 }, 'Resize');
  }

  /**
   * W or H typed for a single text layer (Figma): a width makes auto-width text wrap at it (auto height,
   * height re-measured); a height fixes the box.
   */
  private setTextBoxSize(h: number, field: 'w' | 'h', v: number) {
    const ed = this.ed;
    const style = textStyleOf(ed, h);
    if (!style) return;
    const doc = ed.doc;
    const c = doc.cols;
    const text = String(doc.get(doc.idOf(h), Prop.TEXT) ?? '');
    const props: PropValue[] = [];
    if (field === 'w') {
      const sizing = style.textSizing === TextSizing.FIXED ? TextSizing.FIXED : TextSizing.AUTO_HEIGHT;
      if (sizing !== style.textSizing) props.push({ p: Prop.TEXT_SIZING, v: sizing });
      props.push({ p: Prop.W, v });
      if (sizing === TextSizing.AUTO_HEIGHT) {
        const m = G.measureText(text, style, v);
        if (Math.abs(m.h - c.h[h]) > 1e-6) props.push({ p: Prop.H, v: m.h });
      }
    } else {
      if (style.textSizing !== TextSizing.FIXED) props.push({ p: Prop.TEXT_SIZING, v: TextSizing.FIXED });
      props.push({ p: Prop.H, v });
    }
    ed.session.commit([{ k: OpKind.SET, id: doc.idOf(h), props }], { label: 'Resize' });
    ed.requestRender();
  }

  /** Font size / weight / line height / alignment / sizing on every selected text layer, box re-measured in the same op. */
  setTextProp(prop: TextPropId, value: number) {
    const ed = this.ed;
    if (!isFinite(value)) return;
    const te = ed.textEdit;
    if (te && te.handle >= 0 && ed.selection.length === 1 && ed.selection[0] === te.handle) return te.setStyleProp(prop, value);
    const doc = ed.doc;
    const sel = ed.selection;
    const ops: Op[] = [];
    for (let i = 0; i < sel.length; i++) {
      const h = sel[i];
      const style = textStyleOf(ed, h);
      if (!style) continue;
      const next = { ...style };
      if (prop === Prop.FONT_SIZE) next.fontSize = value = Math.max(1, Math.min(4096, value));
      else if (prop === Prop.FONT_WEIGHT) next.fontWeight = value;
      else if (prop === Prop.LINE_HEIGHT) next.lineHeight = value = Math.max(0, value);
      else if (prop === Prop.TEXT_ALIGN) next.textAlign = value;
      else next.textSizing = value;
      const props: PropValue[] = [{ p: prop, v: value }];
      boxProps(ed, h, String(doc.get(doc.idOf(h), Prop.TEXT) ?? ''), next, props);
      ops.push({ k: OpKind.SET, id: doc.idOf(h), props });
    }
    if (ops.length) ed.session.commit(ops, { label: 'Text' });
    ed.requestRender();
  }

  /** Clip content on every selected frame. */
  setClipContent(v: boolean) {
    const ed = this.ed;
    const doc = ed.doc;
    const ops: Op[] = [];
    for (const h of ed.selection) if (G.kindOf(doc, h) === NodeKind.FRAME) ops.push({ k: OpKind.SET, id: doc.idOf(h), props: [{ p: Prop.CLIP_CONTENT, v }] });
    if (ops.length) ed.session.commit(ops, { label: v ? 'Clip content' : 'Show overflow' });
    ed.requestRender();
  }

  /** Resizes every selected frame to w x h (top-left fixed; children keep their positions). */
  setFrameSize(w: number, h: number) {
    const ed = this.ed;
    const doc = ed.doc;
    const c = doc.cols;
    const ops: Op[] = [];
    for (const n of ed.selection) {
      if (G.kindOf(doc, n) !== NodeKind.FRAME) continue;
      const props: PropValue[] = [
        { p: Prop.W, v: w },
        { p: Prop.H, v: h },
      ];
      const r = c.rotation ? c.rotation[n] : 0;
      if (r !== 0) {
        // keep the rotated top-left corner where it is (rotation is about the box center)
        const o = G.keepCorner(c.x[n], c.y[n], c.w[n], c.h[n], r, w, h);
        props.push({ p: Prop.X, v: o.x }, { p: Prop.Y, v: o.y });
      }
      ops.push({ k: OpKind.SET, id: doc.idOf(n), props });
    }
    if (ops.length) ed.session.commit(ops, { label: 'Resize frame' });
    ed.requestRender();
  }

  /**
   * Adds a frame of a preset size on the page, right of the existing top-level frames (or at the
   * viewport center on an empty page), selects it and brings it into view.
   */
  addFrame(name: string, w: number, h: number): number {
    const ed = this.ed;
    const doc = ed.doc;
    const c = doc.cols;
    const { list, n } = ed.frames.topLevel();
    let x: number;
    let y: number;
    if (n) {
      let right = -Infinity;
      let top = Infinity;
      for (let i = 0; i < n; i++) {
        const f = list[i];
        right = Math.max(right, c.x[f] + c.w[f]);
        top = Math.min(top, c.y[f]);
      }
      x = Math.round(right + 100);
      y = Math.round(top);
    } else {
      const v = ed.getViewport();
      x = Math.round(v.cx - w / 2);
      y = Math.round(v.cy - h / 2);
    }
    const id = ed.session.newId();
    const res = ed.session.commit(
      [
        {
          k: OpKind.CREATE,
          id,
          kind: NodeKind.FRAME,
          parent: ROOT_ID,
          key: G.topKey(doc, ROOT_ID),
          props: [
            { p: Prop.X, v: x },
            { p: Prop.Y, v: y },
            { p: Prop.W, v: w },
            { p: Prop.H, v: h },
            { p: Prop.FILL, v: FRAME_FILL },
            { p: Prop.CLIP_CONTENT, v: true },
            { p: Prop.NAME, v: name },
          ],
        },
      ],
      { label: 'Frame' },
    );
    if (res.rejected.length) {
      ed.toast('Could not add the frame');
      return -1;
    }
    const fh = doc.handleOf(id);
    ed.engine.update(doc);
    ed.setTool('move');
    ed.setSelection([fh]);
    const b = ed.engine.selectionBounds();
    const cam = ed.cam;
    if (b && (cam.toScreenX(b.minX) < 0 || cam.toScreenY(b.minY) < 0 || cam.toScreenX(b.maxX) > cam.vw || cam.toScreenY(b.maxY) > cam.vh)) ed.fitSelection();
    return fh;
  }

  /** Rotation in degrees, counter-clockwise positive (Figma convention), of a single node. */
  setRotation(deg: number) {
    const ed = this.ed;
    const sel = ed.selection;
    if (sel.length !== 1 || !isFinite(deg)) return;
    const doc = ed.doc;
    const P = G.parentMatrix(doc, sel[0]);
    const page = G.normAngle((-deg * Math.PI) / 180);
    ed.session.commit([{ k: OpKind.SET, id: doc.idOf(sel[0]), props: [{ p: Prop.ROTATION, v: G.normAngle(page - Math.atan2(P[1], P[0])) }] }], { label: 'Rotate' });
    ed.requestRender();
  }

  /**
   * Sets a prop on every selected node that can carry it. Live edits (color picker drag) go through
   * one gesture, so the whole drag is a single undo step; `commit` ends it.
   */
  setProp(prop: number, value: (h: number) => number | null, commit: boolean, label: string) {
    const ed = this.ed;
    const sel = ed.selection;
    if (!sel.length) return;
    const doc = ed.doc;
    const ops: Op[] = [];
    for (let i = 0; i < sel.length; i++) {
      const h = sel[i];
      if (!G.canHave(doc.cols.kindFlags[h] & KIND_MASK, prop)) continue;
      const v = value(h);
      if (v === null) continue;
      ops.push({ k: OpKind.SET, id: doc.idOf(h), props: [{ p: prop, v }] });
    }
    let g = this.styleGesture;
    if (!g || g.prop !== prop || g.selV !== ed.selVersion) {
      this.endStyleGesture();
      g = this.styleGesture = { prop, gesture: ed.session.beginGesture(), selV: ed.selVersion };
    }
    if (ops.length) g.gesture.update(ops);
    if (commit) {
      g.gesture.end(label);
      this.styleGesture = null;
    }
    ed.requestRender();
  }

  /** Stroke width, corner radius or opacity (0..1) on every selected node that can carry it. */
  setNumberProp(prop: number, v: number, commit: boolean) {
    if (!isFinite(v)) return;
    const val = prop === Prop.OPACITY ? Math.max(0, Math.min(1, v)) : Math.max(0, v);
    const label = prop === Prop.OPACITY ? 'Opacity' : prop === Prop.CORNER_RADIUS ? 'Corner radius' : 'Stroke width';
    this.setProp(prop, () => val, commit, label);
  }

  endStyleGesture() {
    if (this.styleGesture) {
      this.styleGesture.gesture.end('Style');
      this.styleGesture = null;
    }
  }

  /** Fill / stroke color: rgb (alpha bits ignored) and/or alpha 0..1, keeping the other part per node. */
  setColor(prop: number, rgb: number | null, alpha: number | null, commit: boolean) {
    const c = this.ed.doc.cols;
    const a = alpha === null ? -1 : Math.round(Math.max(0, Math.min(1, alpha)) * 255);
    this.setProp(
      prop,
      (h) => {
        const old = prop === Prop.FILL ? c.fillTable[c.fillIdx[h]] : c.strokeColor[c.strokeIdx ? c.strokeIdx[h] : 0];
        let v = old;
        if (rgb !== null) v = (v & 0xff000000) | (rgb & 0xffffff);
        if (a >= 0) v = (v & 0x00ffffff) | (a << 24);
        return v >>> 0;
      },
      commit,
      prop === Prop.FILL ? 'Fill' : 'Stroke',
    );
  }
}
