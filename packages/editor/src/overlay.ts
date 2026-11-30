// 2D canvas on top of the WebGL canvas (editor.md): selection box, handles, size label, marquee, text
// hover box, and the collaboration layer: remote cursors (interpolated, name label, agent badge) and
// remote selection outlines in each peer's color (moved by the peer's live drag affine). Cost is
// O(visible peers) per rendered frame; peer selection bounds are cached per selection and geometry.

import { KIND_MASK, NodeKind, PRESENCE_VIEW_MARGIN, Prop, type PeerState } from '@linorahq/shared';
import { affineBox, type Affine, type Box } from '@linorahq/engine';
import type { Editor } from './editor.ts';
import * as G from './geometry.ts';

const BLUE = '#0d99ff';
/** Fraction of the remaining distance a remote cursor moves per frame (presence arrives at <= 20 Hz). */
const CURSOR_EASE = 0.35;

function fmt(v: number): string {
  return String(Math.round(v * 100) / 100);
}

interface PeerCache {
  sel: PeerState['selection'];
  geom: number;
  box: Box | null;
}

export class Overlay {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private w = 1;
  private h = 1;
  private dpr = 1;
  private cursors = new Map<number, { x: number; y: number }>();
  private peerBoxes = new Map<number, PeerCache>();
  /** Frame label widths by name (cleared when it grows past 512 names). */
  private labelW = new Map<string, number>();

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
  }

  resize(w: number, h: number, dpr: number) {
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
  }

  /** Draws the overlay; true while remote cursors are still easing (call again next frame). */
  draw(ed: Editor): boolean {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    const cam = ed.cam;
    const d = ed.drag;
    const doc = ed.doc;

    if (d && d.kind === 'marquee') {
      const x0 = cam.toScreenX(Math.min(d.x0, d.x1));
      const y0 = cam.toScreenY(Math.min(d.y0, d.y1));
      const x1 = cam.toScreenX(Math.max(d.x0, d.x1));
      const y1 = cam.toScreenY(Math.max(d.y0, d.y1));
      ctx.fillStyle = 'rgba(13,153,255,0.08)';
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      ctx.strokeStyle = BLUE;
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.round(x1 - x0), Math.round(y1 - y0));
    }

    // text hover box (glyphs get no per-instance outline in the GL pass)
    const hv = ed.hover;
    if (hv > 0 && hv < doc.cols.capacity && (doc.cols.kindFlags[hv] & KIND_MASK) === NodeKind.TEXT && !ed.isSelected(hv)) {
      const hb = doc.bounds(doc.idOf(hv), 'page');
      if (hb) {
        ctx.strokeStyle = BLUE;
        ctx.lineWidth = 2;
        ctx.strokeRect(cam.toScreenX(hb.x), cam.toScreenY(hb.y), hb.w * cam.zoom, hb.h * cam.zoom);
      }
    }

    this.drawFrameLabels(ed);

    // drop target of a move drag (the frame the dragged layers will go into)
    if (d && d.kind === 'move' && d.target > 0 && ed.selection.length && doc.cols.parent[ed.selection[0]] !== d.target) {
      const tb = doc.bounds(doc.idOf(d.target), 'page');
      if (tb) {
        ctx.strokeStyle = BLUE;
        ctx.lineWidth = 2;
        ctx.strokeRect(cam.toScreenX(tb.x), cam.toScreenY(tb.y), tb.w * cam.zoom, tb.h * cam.zoom);
      }
    }

    // text tool: the box being dragged out
    if (d && d.kind === 'textbox' && d.moved) {
      ctx.strokeStyle = BLUE;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      const x0 = cam.toScreenX(Math.min(d.x0, d.x1));
      const y0 = cam.toScreenY(Math.min(d.y0, d.y1));
      ctx.strokeRect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.round(Math.abs(d.x1 - d.x0) * cam.zoom), Math.round(Math.abs(d.y1 - d.y0) * cam.zoom));
      ctx.setLineDash([]);
    }

    const moving = this.drawPeers(ed);

    // in-place text editing: box, selection and caret instead of the selection handles
    if (ed.textEdit) {
      ed.textEdit.draw(ctx);
      return moving;
    }

    const sel = ed.selection;
    if (!sel.length || (d && d.kind === 'pencil') || (ed.bench && ed.bench.mode === 'view')) return moving;

    // single line / arrow: endpoint handles instead of a box
    const line = ed.singleLine();
    if (line >= 0) {
      let [x0, y0, x1, y1] = G.lineEnds(doc, line);
      const t = ed.xf;
      if (t) {
        x0 = t.ax + (x0 - t.ax) * t.sx + t.tx;
        y0 = t.ay + (y0 - t.ay) * t.sy + t.ty;
        x1 = t.ax + (x1 - t.ax) * t.sx + t.tx;
        y1 = t.ay + (y1 - t.ay) * t.sy + t.ty;
      }
      for (const [x, y] of [
        [x0, y0],
        [x1, y1],
      ]) {
        ctx.beginPath();
        ctx.arc(cam.toScreenX(x), cam.toScreenY(y), 4.5, 0, Math.PI * 2);
        ctx.fillStyle = '#fff';
        ctx.fill();
        ctx.strokeStyle = BLUE;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      return moving;
    }

    let b = ed.engine.selectionBounds();
    if (!b) return moving;
    if (ed.xf) b = affineBox(b, ed.xf);
    const sx0 = Math.round(cam.toScreenX(b.minX)) + 0.5;
    const sy0 = Math.round(cam.toScreenY(b.minY)) + 0.5;
    const sx1 = Math.round(cam.toScreenX(b.maxX)) + 0.5;
    const sy1 = Math.round(cam.toScreenY(b.maxY)) + 0.5;
    ctx.strokeStyle = BLUE;
    ctx.lineWidth = 1;
    ctx.strokeRect(sx0, sy0, sx1 - sx0, sy1 - sy0);

    if (!(d && d.kind === 'marquee')) {
      ctx.fillStyle = '#fff';
      for (const [x, y] of [
        [sx0, sy0],
        [sx1, sy0],
        [sx0, sy1],
        [sx1, sy1],
      ]) {
        ctx.fillRect(x - 3.5, y - 3.5, 7, 7);
        ctx.strokeRect(x - 3.5, y - 3.5, 7, 7);
      }
    }

    this.label(`${fmt(b.maxX - b.minX)} × ${fmt(b.maxY - b.minY)}`, (sx0 + sx1) / 2, Math.min(sy1 + 8, this.h - 24), BLUE, true);
    return moving;
  }

  /**
   * Names of the page's top-level frames above their top-left corner (Figma's screen labels), in the
   * frame's rotation; blue when selected. Cost: O(top-level frames) per rendered frame plus one
   * fillText per frame on screen and wider than 24 px. Label rects are kept for clicks (frames.ts).
   */
  private drawFrameLabels(ed: Editor) {
    const L = ed.frames.labels;
    L.n = 0;
    const { list, n } = ed.frames.topLevel();
    if (!n) return;
    const ctx = this.ctx;
    const cam = ed.cam;
    const z = cam.zoom;
    const c = ed.doc.cols;
    const W = this.w;
    const H = this.h;
    let font = false;
    for (let i = 0; i < n; i++) {
      const h = list[i];
      const sw = c.w[h] * z;
      if (sw < 24 || (c.kindFlags[h] & 32) === 0) continue; // tiny or hidden
      const r = c.rotation ? c.rotation[h] : 0;
      let x = cam.toScreenX(c.x[h]);
      let y = cam.toScreenY(c.y[h]);
      if (r !== 0) {
        // rotated top-left corner (rotation is about the box center)
        const hw = c.w[h] / 2;
        const hh = c.h[h] / 2;
        const cx = c.x[h] + hw;
        const cy = c.y[h] + hh;
        const cos = Math.cos(r);
        const sin = Math.sin(r);
        x = cam.toScreenX(cx - cos * hw + sin * hh);
        y = cam.toScreenY(cy - sin * hw - cos * hh);
      }
      const sh = c.h[h] * z;
      const ext = sw + sh;
      if (x > W + ext || y > H + ext + 20 || x < -ext - 20 || y < -ext - 20) continue;
      if (!font) {
        ctx.font = '500 11px Inter, -apple-system, system-ui, sans-serif';
        ctx.textBaseline = 'alphabetic';
        font = true;
      }
      const id = ed.doc.idOf(h);
      const raw = ed.doc.get(id, Prop.NAME);
      const name = typeof raw === 'string' && raw ? raw : 'Frame';
      let tw = this.labelW.get(name);
      if (tw === undefined) {
        if (this.labelW.size > 512) this.labelW.clear();
        tw = ctx.measureText(name).width;
        this.labelW.set(name, tw);
      }
      const maxW = Math.max(0, sw);
      const sel = ed.isSelected(h);
      ctx.fillStyle = sel ? BLUE : ed.hover === h ? '#333' : '#8a8a8a';
      if (r !== 0) {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(r);
        ctx.fillText(name, 0, -6, maxW);
        ctx.restore();
      } else ctx.fillText(name, x, y - 6, maxW);
      ed.frames.pushLabel(h, x, y - 19, Math.min(tw, maxW), 17);
    }
  }

  private label(text: string, x: number, y: number, color: string, center: boolean) {
    const ctx = this.ctx;
    ctx.font = '500 11px Inter, -apple-system, system-ui, sans-serif';
    const tw = ctx.measureText(text).width + 10;
    const lx = Math.round(center ? x - tw / 2 : x);
    const ly = Math.round(y);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(lx, ly, tw, 18, 3);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, lx + 5, ly + 9.5);
  }

  /** Remote selections and cursors. True while any cursor is still easing toward its target. */
  private drawPeers(ed: Editor): boolean {
    const peers = ed.session.peers();
    if (!peers.size) {
      this.cursors.clear();
      this.peerBoxes.clear();
      return false;
    }
    const ctx = this.ctx;
    const cam = ed.cam;
    let moving = false;
    const mx = this.w * PRESENCE_VIEW_MARGIN;
    const my = this.h * PRESENCE_VIEW_MARGIN;
    for (const id of [...this.cursors.keys()]) if (!peers.has(id)) this.cursors.delete(id);
    for (const p of peers.values()) {
      // selection outline (moved by the peer's live drag)
      let box = this.peerBox(ed, p);
      if (box) {
        if (p.drag) box = affineBox(box, p.drag as Affine);
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(Math.round(cam.toScreenX(box.minX)) + 0.5, Math.round(cam.toScreenY(box.minY)) + 0.5, Math.round((box.maxX - box.minX) * cam.zoom), Math.round((box.maxY - box.minY) * cam.zoom));
      }
      if (!p.cursor) {
        this.cursors.delete(p.clientId);
        continue;
      }
      let c = this.cursors.get(p.clientId);
      if (!c) this.cursors.set(p.clientId, (c = { x: p.cursor.x, y: p.cursor.y }));
      c.x += (p.cursor.x - c.x) * CURSOR_EASE;
      c.y += (p.cursor.y - c.y) * CURSOR_EASE;
      if (Math.abs(p.cursor.x - c.x) * cam.zoom > 0.5 || Math.abs(p.cursor.y - c.y) * cam.zoom > 0.5) moving = true;
      else {
        c.x = p.cursor.x;
        c.y = p.cursor.y;
      }
      const x = cam.toScreenX(c.x);
      const y = cam.toScreenY(c.y);
      // interest management (ADR 0203): cursors outside the viewport grown by PRESENCE_VIEW_MARGIN stop
      // being relayed, so the last one received there is stale: hide it (and re-enter without easing)
      if (x < -mx || y < -my || x > this.w + mx || y > this.h + my) {
        this.cursors.delete(p.clientId);
        continue;
      }
      if (x < -50 || y < -50 || x > this.w + 50 || y > this.h + 50) continue;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x, y + 16);
      ctx.lineTo(x + 4.5, y + 12);
      ctx.lineTo(x + 11, y + 12);
      ctx.closePath();
      ctx.fillStyle = p.color;
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1;
      ctx.stroke();
      this.label(p.kind === 'agent' ? `${p.name} · agent` : p.name, x + 10, y + 16, p.color, false);
    }
    return moving;
  }

  private peerBox(ed: Editor, p: PeerState): Box | null {
    const s = p.selection;
    if (s.mode === 'bounds') return s.count ? { minX: s.bounds.x, minY: s.bounds.y, maxX: s.bounds.x + s.bounds.w, maxY: s.bounds.y + s.bounds.h } : null;
    if (!s.ids.length) return null;
    const geom = ed.engine.scene.geomVersion;
    const cached = this.peerBoxes.get(p.clientId);
    if (cached && cached.sel === s && cached.geom === geom) return cached.box;
    const doc = ed.doc;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const id of s.ids) {
      const r = doc.bounds(id, 'page');
      if (!r) continue;
      x0 = Math.min(x0, r.x);
      y0 = Math.min(y0, r.y);
      x1 = Math.max(x1, r.x + r.w);
      y1 = Math.max(y1, r.y + r.h);
    }
    const box = x0 <= x1 ? { minX: x0, minY: y0, maxX: x1, maxY: y1 } : null;
    this.peerBoxes.set(p.clientId, { sel: s, geom, box });
    return box;
  }
}
