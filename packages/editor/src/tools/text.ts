// Text tool (T) and in-place text editing (editor.md "Text"). Click = auto-width text, drag = fixed-width
// text (wraps at the dragged width, height follows). Editing uses a hidden, IME-safe <textarea>: the
// browser handles typing, composition, clipboard, word moves and its own undo; the canvas keeps drawing
// the text with the engine's SDF glyphs from the doc, and the overlay draws the box, the selection and
// the composition underline. The caret is a DOM element (CSS-free blink through the Web Animations API),
// so a blinking caret never redraws the WebGL scene. Up/Down, Home/End and Cmd+Left/Right follow the
// doc's line layout (text/layout.ts, same breaks as the engine), not the textarea's.
//
// Every keystroke is one SET {text, w, h, x, y} in the edit's Gesture (ADR 0014: the author measures with
// @linorahq/doc/text and writes the box in the same op), so peers see typing live and the whole edit is one
// undo step. A new text that ends empty is cancelled (nothing in the undo stack); an existing text
// emptied by the edit is deleted.

import { KIND_MASK, NodeKind, OpKind, Prop, ROOT_ID, TextSizing, type Gesture, type NodeId, type PropValue } from '@linorahq/shared';
import { lineHeightPx } from '@linorahq/doc/text';
import { rgba } from '../color.ts';
import type { Editor } from '../editor.ts';
import * as G from '../geometry.ts';
import { alignAnchor, anchoredOrigin, caretPos, indexAt, indexOnLine, layoutText, lineOf, measureBox, selectionRects, wordAt, type TextLayout, type TextStyle } from '../text/layout.ts';
import { DRAG_THRESHOLD } from './shape.ts';
import type { DragHandler, DragOf, PointerInput, ToolHandler } from './types.ts';

export const TEXT_FILL = rgba(0, 0, 0);
/** Prop default (props.ts); new text uses it, so it is not written. */
export const DEFAULT_FONT_SIZE = 16;
const MAX_TEXT_BYTES = 65535;
/** Updates per gesture before it is ended and a new one started (bounds the gesture's inverse list). */
const ROLL_UPDATES = 256;
const BLUE = '#0d99ff';

export function textStyleOf(ed: Editor, h: number): TextStyle | null {
  const v = ed.doc.textView(h);
  if (!v) return null;
  return { fontSize: v.fontSize, fontWeight: v.fontWeight, lineHeight: v.lineHeight, textAlign: v.textAlign, textSizing: v.textSizing };
}

function isText(ed: Editor, h: number): boolean {
  return h > 0 && (ed.doc.cols.kindFlags[h] & KIND_MASK) === NodeKind.TEXT;
}

/**
 * Size (and anchored origin) props for `text` in node h under `style`: auto-width boxes keep their
 * alignment edge (left / center / right), auto-height boxes keep their top, fixed boxes keep both.
 */
export function boxProps(ed: Editor, h: number, text: string, style: TextStyle, props: PropValue[]) {
  if (style.textSizing === TextSizing.FIXED) return;
  const c = ed.doc.cols;
  const w = c.w[h];
  const hh = c.h[h];
  const size = measureBox(text, style, w, hh);
  const r = c.rotation ? c.rotation[h] : 0;
  const o = anchoredOrigin(c.x[h], c.y[h], w, hh, r, size.w, size.h, style.textSizing === TextSizing.AUTO_WIDTH ? alignAnchor(style.textAlign) : 0);
  if (Math.abs(size.w - w) > 1e-6) props.push({ p: Prop.W, v: size.w });
  if (Math.abs(size.h - hh) > 1e-6) props.push({ p: Prop.H, v: size.h });
  if (Math.abs(o.x - c.x[h]) > 1e-6) props.push({ p: Prop.X, v: o.x });
  if (Math.abs(o.y - c.y[h]) > 1e-6) props.push({ p: Prop.Y, v: o.y });
}

// ---------------------------------------------------------------- tool and drags

export const textTool: ToolHandler = {
  cursor: 'text',
  down(ed, p) {
    const hit = ed.engine.hitTest(p.wx, p.wy, 4 / ed.cam.zoom);
    if (isText(ed, hit)) {
      ed.startTextEdit(hit)?.pointerDown(p);
      return;
    }
    ed.drag = { kind: 'textbox', x0: p.wx, y0: p.wy, x1: p.wx, y1: p.wy, sx: p.sx, sy: p.sy, moved: false };
  },
};

export const textboxDrag: DragHandler<DragOf<'textbox'>> = {
  move(ed, d, p) {
    if (!d.moved && Math.hypot(p.sx - d.sx, p.sy - d.sy) < DRAG_THRESHOLD) return;
    d.moved = true;
    d.x1 = p.wx;
    d.y1 = p.wy;
    ed.requestRender();
  },
  up(ed, d) {
    createText(ed, d);
  },
};

export const textselDrag: DragHandler<DragOf<'textsel'>> = {
  move(ed, d, p) {
    ed.textEdit?.dragTo(d.anchor, p);
  },
};

/** Creates a text node (in the frame under the start point) and starts editing it. */
function createText(ed: Editor, d: DragOf<'textbox'>) {
  const doc = ed.doc;
  const parent = ed.frames.frameAt(d.x0, d.y0);
  const pid = parent > 0 ? doc.idOf(parent) : ROOT_ID;
  const M = parent > 0 ? G.worldMatrix(doc, parent) : null;
  const toLocal = (x: number, y: number): [number, number] => (M ? G.applyInv(M, x, y) : [x, y]);
  const lh = lineHeightPx(DEFAULT_FONT_SIZE, 0);
  const [ax, ay] = toLocal(d.x0, d.y0);
  let x: number;
  let y: number;
  let w = 0;
  let sizing: number = TextSizing.AUTO_WIDTH;
  if (d.moved) {
    const [bx] = toLocal(d.x1, d.y1);
    x = Math.round(Math.min(ax, bx));
    y = Math.round(Math.min(ay, toLocal(d.x1, d.y1)[1]));
    w = Math.max(1, Math.round(Math.abs(bx - ax)));
    sizing = TextSizing.AUTO_HEIGHT;
  } else {
    // the click point is the middle of the first line
    x = Math.round(ax);
    y = Math.round(ay - lh / 2);
  }
  const props: PropValue[] = [
    { p: Prop.X, v: x },
    { p: Prop.Y, v: y },
    { p: Prop.W, v: w },
    { p: Prop.H, v: lh },
    { p: Prop.FILL, v: TEXT_FILL },
  ];
  if (sizing !== TextSizing.AUTO_WIDTH) props.push({ p: Prop.TEXT_SIZING, v: sizing });
  const id = ed.session.newId();
  const gesture = ed.session.beginGesture();
  gesture.update([{ k: OpKind.CREATE, id, kind: NodeKind.TEXT, parent: pid, key: G.topKey(doc, pid), props }]);
  const h = doc.handleOf(id);
  if (h < 0) {
    gesture.cancel();
    ed.toast('Could not create the text');
    return;
  }
  ed.engine.update(doc);
  ed.startTextEdit(h, { gesture, isNew: true });
}

// ---------------------------------------------------------------- editing session

function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

export interface TextEditOptions {
  /** Gesture that already created the node (new text); otherwise a fresh one. */
  gesture?: Gesture;
  isNew?: boolean;
  /** Initial selection: 'all' (Enter), 'end' (default) or a [start, end) range. */
  select?: 'all' | 'end' | [number, number];
}

export class TextEdit {
  readonly id: NodeId;
  readonly isNew: boolean;
  private readonly ed: Editor;
  private gesture: Gesture;
  private updates = 0;
  private rolled = false;
  private readonly ta: HTMLTextAreaElement;
  private readonly caret: HTMLDivElement;
  private readonly blink: Animation | null;
  /** Text as last written to (or adopted from) the doc. */
  private text: string;
  private layout: TextLayout | null = null;
  private layoutKey = '';
  private docV = -1;
  /** Remembered caret x for Up/Down runs (box space). */
  private goalX: number | null = null;
  private composing = false;
  private compStart = 0;
  private compBase = 0;
  private caretKey = '';
  private closed = false;

  constructor(ed: Editor, h: number, opts: TextEditOptions) {
    this.ed = ed;
    this.id = ed.doc.idOf(h);
    this.isNew = opts.isNew ?? false;
    this.gesture = opts.gesture ?? ed.session.beginGesture();
    this.text = String(ed.doc.get(this.id, Prop.TEXT) ?? '');
    this.docV = ed.docVersion;

    const ta = document.createElement('textarea');
    this.ta = ta;
    ta.value = this.text;
    ta.spellcheck = false;
    ta.setAttribute('autocomplete', 'off');
    ta.setAttribute('autocorrect', 'off');
    ta.setAttribute('autocapitalize', 'off');
    ta.setAttribute('aria-label', 'Edit text');
    ta.setAttribute('data-ln-text-edit', '');
    // Positioned at the caret (IME candidate windows open there); invisible; never takes pointer input.
    Object.assign(ta.style, {
      position: 'absolute',
      left: '0',
      top: '0',
      width: '1px',
      height: '16px',
      margin: '0',
      padding: '0',
      border: '0',
      outline: 'none',
      resize: 'none',
      overflow: 'hidden',
      whiteSpace: 'pre',
      opacity: '0',
      pointerEvents: 'none',
      background: 'transparent',
      color: 'transparent',
      caretColor: 'transparent',
      fontFamily: 'Inter, sans-serif',
      lineHeight: '1',
      transformOrigin: '0 0',
      zIndex: '0',
    } satisfies Partial<CSSStyleDeclaration>);
    const caret = document.createElement('div');
    this.caret = caret;
    Object.assign(caret.style, {
      position: 'absolute',
      left: '0',
      top: '0',
      width: '1px',
      height: '0',
      background: '#000',
      pointerEvents: 'none',
      transformOrigin: '0 0',
      zIndex: '1',
      display: 'none',
    } satisfies Partial<CSSStyleDeclaration>);
    ed.stage.appendChild(ta);
    ed.stage.appendChild(caret);
    this.blink =
      typeof caret.animate === 'function'
        ? caret.animate(
            [
              { opacity: 1, offset: 0 },
              { opacity: 1, offset: 0.5 },
              { opacity: 0, offset: 0.5 },
              { opacity: 0, offset: 1 },
            ],
            { duration: 1060, iterations: Infinity },
          )
        : null;

    ta.addEventListener('input', this.onInput);
    ta.addEventListener('keydown', this.onKey);
    ta.addEventListener('compositionstart', this.onCompStart);
    ta.addEventListener('compositionend', this.onCompEnd);
    ta.addEventListener('blur', this.onBlur);
    ta.addEventListener('select', this.onSelect);
    document.addEventListener('selectionchange', this.onSelect);
    // keep the textarea focused through canvas clicks (a mousedown on the canvas would move focus to body)
    ed.canvas.addEventListener('mousedown', this.onCanvasMouseDown);

    const sel = opts.select ?? 'end';
    if (sel === 'all') ta.setSelectionRange(0, ta.value.length);
    else if (sel === 'end') ta.setSelectionRange(ta.value.length, ta.value.length);
    else ta.setSelectionRange(sel[0], sel[1]);
    ta.focus({ preventScroll: true });
    ed.requestRender();
  }

  get handle(): number {
    return this.ed.doc.handleOf(this.id);
  }

  /** Current text (what the doc holds for this node, as far as this editor knows). */
  get value(): string {
    return this.text;
  }

  // ---------------------------------------------------------------- doc writes

  private update(props: PropValue[]) {
    this.gesture.update([{ k: OpKind.SET, id: this.id, props }]);
    if (++this.updates >= ROLL_UPDATES) {
      // a long edit: close this undo step and continue in a new one
      this.gesture.end(this.isNew && !this.rolled ? 'Add text' : 'Edit text');
      this.gesture = this.ed.session.beginGesture();
      this.updates = 0;
      this.rolled = true;
    }
    this.ed.requestRender();
  }

  private write(v: string) {
    const h = this.handle;
    if (h < 0) return this.ed.endTextEdit();
    const style = textStyleOf(this.ed, h);
    if (!style) return this.ed.endTextEdit();
    const props: PropValue[] = [{ p: Prop.TEXT, v }];
    boxProps(this.ed, h, v, style, props);
    this.text = v;
    this.layout = null;
    this.update(props);
  }

  /** Style change while editing (Cmd+B): the prop and the re-measured box in one op. */
  setStyleProp(prop: number, value: number) {
    const h = this.handle;
    const style = h >= 0 ? textStyleOf(this.ed, h) : null;
    if (!style) return;
    const next = { ...style };
    if (prop === Prop.FONT_WEIGHT) next.fontWeight = value;
    else if (prop === Prop.FONT_SIZE) next.fontSize = value;
    else if (prop === Prop.LINE_HEIGHT) next.lineHeight = value;
    else if (prop === Prop.TEXT_ALIGN) next.textAlign = value;
    else if (prop === Prop.TEXT_SIZING) next.textSizing = value;
    const props: PropValue[] = [{ p: prop, v: value }];
    boxProps(this.ed, h, this.text, next, props);
    this.layout = null;
    this.update(props);
  }

  private onInput = () => {
    const v = this.ta.value;
    if (v === this.text) return;
    if (utf8Length(v) > MAX_TEXT_BYTES) {
      if (!this.composing) {
        const at = Math.min(this.ta.selectionStart, this.text.length);
        this.ta.value = this.text;
        this.ta.setSelectionRange(at, at);
      }
      this.ed.toast('Text is limited to 64 KB');
      return;
    }
    this.write(v);
    this.restartBlink();
  };

  // ---------------------------------------------------------------- keyboard and selection

  private onKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return; // the IME owns these keys
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key;
    if (k === 'Escape' || (k === 'Enter' && mod)) {
      e.preventDefault();
      this.ed.endTextEdit();
      return;
    }
    if (k === 'Tab') {
      e.preventDefault();
      return;
    }
    if (mod && !e.altKey && (k === 'b' || k === 'B')) {
      e.preventDefault();
      const h = this.handle;
      const st = h >= 0 ? textStyleOf(this.ed, h) : null;
      if (st) this.setStyleProp(Prop.FONT_WEIGHT, st.fontWeight >= 600 ? 400 : 700);
      return;
    }
    if ((k === 'ArrowUp' || k === 'ArrowDown') && !mod && !e.altKey) {
      e.preventDefault();
      this.vertical(k === 'ArrowUp' ? -1 : 1, e.shiftKey);
      return;
    }
    if (((k === 'Home' || k === 'End') && !mod) || (e.metaKey && !e.altKey && (k === 'ArrowLeft' || k === 'ArrowRight'))) {
      e.preventDefault();
      this.lineEdge(k === 'Home' || k === 'ArrowLeft' ? 0 : 1, e.shiftKey);
      return;
    }
    if (k !== 'Shift' && k !== 'Meta' && k !== 'Control' && k !== 'Alt') this.goalX = null;
    // the caret moves in the default action, before the next frame reads it
    this.ed.requestRender();
    this.restartBlink();
  };

  private onSelect = () => {
    if (!this.closed) this.ed.requestRender();
  };

  private onCompStart = () => {
    this.composing = true;
    this.compStart = this.ta.selectionStart;
    this.compBase = this.ta.value.length - (this.ta.selectionEnd - this.ta.selectionStart);
  };

  private onCompEnd = () => {
    this.composing = false;
    // some browsers end composition without a trailing input event
    if (this.ta.value !== this.text) this.onInput();
    this.ed.requestRender();
  };

  private onBlur = () => {
    if (this.closed) return;
    // the window lost focus (app switch): keep editing; focus returns with the window
    if (!document.hasFocus()) return;
    this.ed.endTextEdit();
  };

  private onCanvasMouseDown = (e: MouseEvent) => {
    e.preventDefault();
    if (this.ed.drag?.kind !== 'textsel') return;
    if (e.detail === 2) {
      const [s, t] = wordAt(this.text, this.ta.selectionStart);
      this.setSel(s, t);
    } else if (e.detail >= 3) this.setSel(0, this.text.length);
  };

  private focusIndex(): { anchor: number; focus: number } {
    const ta = this.ta;
    return ta.selectionDirection === 'backward' ? { anchor: ta.selectionEnd, focus: ta.selectionStart } : { anchor: ta.selectionStart, focus: ta.selectionEnd };
  }

  private setSel(anchor: number, focus: number) {
    this.ta.setSelectionRange(Math.min(anchor, focus), Math.max(anchor, focus), focus < anchor ? 'backward' : 'forward');
    this.ed.requestRender();
    this.restartBlink();
  }

  private vertical(dir: -1 | 1, extend: boolean) {
    const L = this.getLayout();
    if (!L) return;
    const { anchor, focus } = this.focusIndex();
    const pos = caretPos(L, focus);
    if (this.goalX === null) this.goalX = pos.x;
    const li = pos.line + dir;
    const idx = li < 0 ? 0 : li >= L.lines.length ? this.text.length : indexOnLine(L, li, this.goalX);
    this.setSel(extend ? anchor : idx, idx);
  }

  private lineEdge(which: 0 | 1, extend: boolean) {
    const L = this.getLayout();
    if (!L) return;
    const { anchor, focus } = this.focusIndex();
    const line = L.lines[lineOf(L, focus)];
    const idx = which ? line.end : line.start;
    this.goalX = null;
    this.setSel(extend ? anchor : idx, idx);
  }

  // ---------------------------------------------------------------- pointer (from the editor)

  /** Page point -> text box space. */
  private toBox(wx: number, wy: number): [number, number] {
    return G.pageToLocal(this.ed.doc, this.handle, wx, wy);
  }

  /** Pointer-down while editing: inside the box places the caret (shift extends) and starts a text drag. */
  pointerDown(p: PointerInput): boolean {
    const h = this.handle;
    const L = this.getLayout();
    if (h < 0 || !L) return false;
    const c = this.ed.doc.cols;
    const [lx, ly] = this.toBox(p.wx, p.wy);
    const tol = 6 / this.ed.cam.zoom;
    if (lx < -tol || ly < -tol || lx > c.w[h] + tol || ly > Math.max(c.h[h], L.lh) + tol) return false;
    const idx = indexAt(L, lx, ly);
    const anchor = p.shift ? this.focusIndex().anchor : idx;
    this.goalX = null;
    this.setSel(anchor, idx);
    this.ed.drag = { kind: 'textsel', anchor };
    if (document.activeElement !== this.ta) this.ta.focus({ preventScroll: true });
    return true;
  }

  /** Collapsed caret at the page point (double-click entry). */
  placeAt(wx: number, wy: number) {
    const L = this.getLayout();
    if (!L) return;
    const [lx, ly] = this.toBox(wx, wy);
    const i = indexAt(L, lx, ly);
    this.setSel(i, i);
  }

  dragTo(anchor: number, p: PointerInput) {
    const L = this.getLayout();
    if (!L) return;
    const [lx, ly] = this.toBox(p.wx, p.wy);
    this.setSel(anchor, indexAt(L, lx, ly));
  }

  // ---------------------------------------------------------------- drawing (overlay, per rendered frame)

  /** Adopts remote changes to the edited node (whole-string last-writer-wins) and drops a deleted node. */
  private sync(): boolean {
    const ed = this.ed;
    if (ed.docVersion === this.docV) return true;
    this.docV = ed.docVersion;
    this.layout = null;
    const h = this.handle;
    if (!isText(ed, h)) {
      queueMicrotask(() => {
        if (ed.textEdit === this) ed.endTextEdit();
      });
      return false;
    }
    if (this.composing) return true;
    const t = String(ed.doc.get(this.id, Prop.TEXT) ?? '');
    if (t !== this.text) {
      const a = Math.min(this.ta.selectionStart, t.length);
      const b = Math.min(this.ta.selectionEnd, t.length);
      this.ta.value = t;
      this.ta.setSelectionRange(a, b);
      this.text = t;
    }
    return true;
  }

  private getLayout(): TextLayout | null {
    const h = this.handle;
    const style = h >= 0 ? textStyleOf(this.ed, h) : null;
    if (!style) return null;
    const w = this.ed.doc.cols.w[h];
    const key = `${style.fontSize}|${style.fontWeight}|${style.lineHeight}|${style.textAlign}|${style.textSizing}|${w}`;
    if (!this.layout || key !== this.layoutKey || this.layout.text !== this.text) {
      this.layout = layoutText(this.text, style, w);
      this.layoutKey = key;
    }
    return this.layout;
  }

  /** Box outline, selection, composition underline (overlay canvas) and the caret / IME anchor (DOM). */
  draw(ctx: CanvasRenderingContext2D) {
    if (this.closed || !this.sync()) return;
    const ed = this.ed;
    const h = this.handle;
    const L = this.getLayout();
    if (h < 0 || !L) return;
    const doc = ed.doc;
    const cam = ed.cam;
    const z = cam.zoom;
    const M = G.worldMatrix(doc, h);
    const a = z * M[0];
    const b = z * M[1];
    const c = z * M[2];
    const d = z * M[3];
    const e = (M[4] - cam.x) * z;
    const f = (M[5] - cam.y) * z;
    const w = doc.cols.w[h];
    const hh = Math.max(doc.cols.h[h], L.lh);
    ctx.save();
    ctx.transform(a, b, c, d, e, f);
    ctx.strokeStyle = BLUE;
    ctx.lineWidth = 1 / z;
    ctx.strokeRect(0, 0, w, hh);
    const s0 = this.ta.selectionStart;
    const s1 = this.ta.selectionEnd;
    if (s1 > s0 && !this.composing) {
      ctx.fillStyle = 'rgba(13,153,255,0.28)';
      for (const r of selectionRects(L, s0, s1)) ctx.fillRect(r.x, r.y, r.w, r.h);
    }
    if (this.composing) {
      const end = this.compStart + Math.max(0, this.ta.value.length - this.compBase);
      ctx.fillStyle = '#000';
      const off = L.lh / 2 + L.style.fontSize * 0.55;
      for (const r of selectionRects(L, this.compStart, end)) ctx.fillRect(r.x, r.y + off, r.w, 1.5 / z);
    }
    ctx.restore();

    // caret (collapsed selection or composing) and the textarea at the caret for the IME
    const pos = caretPos(L, s1);
    const ch = Math.min(L.lh, L.style.fontSize * 1.25);
    const cy = pos.y + L.lh / 2 - ch / 2;
    const sx = a * pos.x + c * cy + e;
    const sy = b * pos.x + d * cy + f;
    const rot = Math.atan2(M[1], M[0]);
    const show = s0 === s1 || this.composing;
    const transform = `translate(${sx}px, ${sy}px) rotate(${rot}rad)`;
    const cs = this.caret.style;
    cs.display = show ? 'block' : 'none';
    cs.transform = transform;
    cs.height = `${Math.max(1, ch * z)}px`;
    cs.width = z >= 4 ? '2px' : '1px';
    const ts = this.ta.style;
    ts.transform = transform;
    ts.height = `${Math.max(1, ch * z)}px`;
    ts.fontSize = `${Math.max(1, L.style.fontSize * z)}px`;
    const key = `${sx}|${sy}|${s0}|${s1}`;
    if (key !== this.caretKey) {
      this.caretKey = key;
      this.restartBlink();
    }
  }

  private restartBlink() {
    if (this.blink) this.blink.currentTime = 0;
  }

  // ---------------------------------------------------------------- end

  /** Ends the edit: commits (one undo step), or cancels / deletes when the text is empty. Returns the node handle or -1. */
  finish(): number {
    if (this.closed) return -1;
    this.closed = true;
    const ed = this.ed;
    const ta = this.ta;
    ta.removeEventListener('input', this.onInput);
    ta.removeEventListener('keydown', this.onKey);
    ta.removeEventListener('compositionstart', this.onCompStart);
    ta.removeEventListener('compositionend', this.onCompEnd);
    ta.removeEventListener('blur', this.onBlur);
    ta.removeEventListener('select', this.onSelect);
    document.removeEventListener('selectionchange', this.onSelect);
    ed.canvas.removeEventListener('mousedown', this.onCanvasMouseDown);
    this.blink?.cancel();
    ta.remove();
    this.caret.remove();
    const h = this.handle;
    if (h < 0) {
      this.gesture.end('Edit text');
      return -1;
    }
    if (this.text.length === 0) {
      this.gesture.cancel();
      // a new text without rolled steps is gone with its CREATE; anything else is deleted (one undo step)
      if ((!this.isNew || this.rolled) && ed.doc.handleOf(this.id) >= 0) ed.session.commit([{ k: OpKind.DELETE, ids: [this.id] }], { label: 'Delete' });
      return -1;
    }
    this.gesture.end(this.isNew && !this.rolled ? 'Add text' : 'Edit text');
    return h;
  }
}
