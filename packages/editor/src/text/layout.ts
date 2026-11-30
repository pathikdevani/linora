// Text layout for in-place editing (caret, selection, click-to-index, line navigation). It mirrors the
// engine's glyph layout (packages/engine derive.ts textLine, ADR 0502 point 7) exactly: lines come from
// @linorahq/doc/text forEachLine on the UTF-8 bytes (maxWidth null for AUTO_WIDTH, else the box width), line i
// spans y in [i*lh, (i+1)*lh), x starts at 0 / (w-lw)/2 / w-lw for LEFT / CENTER / RIGHT and advances by
// advanceUnits * size / unitsPerEm per code point. Offsets here are UTF-16 indices (textarea selection);
// a line break always consumes exactly one char (the wrap space or '\n'), so line L+1 starts at end(L)+1.
//
// Only the node being edited is laid out (one small object per line), never the whole doc.

import { TextAlign, TextSizing } from '@linorahq/shared';
import { FONT_METRICS, advanceUnits, createTextMeasurer, forEachLine, lineHeightPx } from '@linorahq/doc/text';

export interface TextStyle {
  fontSize: number;
  fontWeight: number;
  /** px; 0 = auto (1.4 x font size). */
  lineHeight: number;
  textAlign: number;
  textSizing: number;
}

export interface TextLine {
  /** UTF-16 [start, end) of the line's chars (the consumed break char is not included). */
  start: number;
  end: number;
  /** Alignment offset of the line's first char in box space. */
  x: number;
  w: number;
}

export interface TextLayout {
  text: string;
  style: TextStyle;
  boxW: number;
  lh: number;
  lines: TextLine[];
}

const encoder = new TextEncoder();
const measurer = createTextMeasurer();

/** Advance of one code point in px. */
function adv(cp: number, style: TextStyle): number {
  return (advanceUnits(cp, style.fontWeight) * style.fontSize) / FONT_METRICS.unitsPerEm;
}

/** Lays out `text` in a box of width `boxW` (same breaks and offsets as the engine). */
export function layoutText(text: string, style: TextStyle, boxW: number): TextLayout {
  const bytes = encoder.encode(text);
  // UTF-8 byte offset -> UTF-16 index (lead bytes only; continuation bytes map to their code point)
  const map = new Int32Array(bytes.length + 1);
  let u = 0;
  for (let i = 0; i < bytes.length; ) {
    const c = bytes[i];
    const n = c < 0x80 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
    for (let k = 0; k < n && i + k < bytes.length; k++) map[i + k] = u;
    i += n;
    u += n === 4 ? 2 : 1;
  }
  map[bytes.length] = u;
  const lines: TextLine[] = [];
  const maxW = style.textSizing === TextSizing.AUTO_WIDTH ? null : boxW;
  forEachLine(bytes, 0, bytes.length, style.fontSize, style.fontWeight, maxW, (bs, be, lw) => {
    const x = style.textAlign === TextAlign.CENTER ? (boxW - lw) / 2 : style.textAlign === TextAlign.RIGHT ? boxW - lw : 0;
    lines.push({ start: map[bs], end: map[be], x, w: lw });
  });
  return { text, style, boxW, lh: lineHeightPx(style.fontSize, style.lineHeight), lines };
}

/** Box size for `text` under the sizing rule (ADR 0014: the author writes these in the same op). */
export function measureBox(text: string, style: TextStyle, w: number, h: number): { w: number; h: number } {
  if (style.textSizing === TextSizing.FIXED) return { w, h };
  const m = measurer.measure(text, style.fontSize, style.fontWeight, style.lineHeight, style.textSizing === TextSizing.AUTO_WIDTH ? null : w);
  return style.textSizing === TextSizing.AUTO_WIDTH ? { w: m.w, h: m.h } : { w, h: m.h };
}

/** Line holding the caret at UTF-16 index `i` (an index at a line's end stays on that line). */
export function lineOf(L: TextLayout, i: number): number {
  const lines = L.lines;
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lines[mid].start <= i) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** x of the caret before UTF-16 index `i` on line `li` (box space). */
export function caretX(L: TextLayout, li: number, i: number): number {
  const line = L.lines[li];
  const t = L.text;
  let x = line.x;
  const end = Math.min(i, line.end);
  for (let k = line.start; k < end; k++) {
    const cp = t.codePointAt(k)!;
    x += adv(cp, L.style);
    if (cp > 0xffff) k++;
  }
  return x;
}

/** Caret position (box space): line index, x, and the line's top y. */
export function caretPos(L: TextLayout, i: number): { line: number; x: number; y: number } {
  const li = lineOf(L, i);
  return { line: li, x: caretX(L, li, i), y: li * L.lh };
}

/** Index on line `li` closest to box-space x. */
export function indexOnLine(L: TextLayout, li: number, x: number): number {
  const line = L.lines[Math.max(0, Math.min(L.lines.length - 1, li))];
  const t = L.text;
  let cx = line.x;
  if (x <= cx) return line.start;
  for (let k = line.start; k < line.end; ) {
    const cp = t.codePointAt(k)!;
    const a = adv(cp, L.style);
    if (x < cx + a / 2) return k;
    cx += a;
    k += cp > 0xffff ? 2 : 1;
  }
  return line.end;
}

/** UTF-16 index nearest to a box-space point (click-to-caret). */
export function indexAt(L: TextLayout, x: number, y: number): number {
  const li = Math.max(0, Math.min(L.lines.length - 1, Math.floor(y / L.lh)));
  return indexOnLine(L, li, x);
}

/** Box-space rectangles covering the selection [a, b) (one per touched line). */
export function selectionRects(L: TextLayout, a: number, b: number): { x: number; y: number; w: number; h: number }[] {
  const out: { x: number; y: number; w: number; h: number }[] = [];
  if (b <= a) return out;
  const first = lineOf(L, a);
  for (let li = first; li < L.lines.length; li++) {
    const line = L.lines[li];
    if (line.start > b) break;
    const s = Math.max(a, line.start);
    const e = Math.min(b, line.end);
    const x0 = caretX(L, li, s);
    let x1 = caretX(L, li, e);
    // the selection continues past this line's end (newline / wrap space): show a small tail
    if (b > line.end && li < L.lines.length - 1) x1 += adv(32, L.style);
    if (x1 > x0) out.push({ x: x0, y: li * L.lh, w: x1 - x0, h: L.lh });
  }
  return out;
}

/** Word boundaries around index i (double-click): [start, end). */
export function wordAt(text: string, i: number): [number, number] {
  const isWord = (c: string) => /[\p{L}\p{N}_]/u.test(c);
  if (!text.length) return [0, 0];
  let k = Math.min(i, text.length - 1);
  if (!isWord(text[k]) && k > 0 && isWord(text[k - 1])) k--;
  if (!isWord(text[k])) return [k, k + 1];
  let s = k;
  let e = k + 1;
  while (s > 0 && isWord(text[s - 1])) s--;
  while (e < text.length && isWord(text[e])) e++;
  return [s, e];
}

/**
 * Parent-space top-left (x, y) that keeps the box's anchor fixed when it changes from (w, h) to (w2, h2)
 * under rotation r (about the box center). anchorX: 0 = left, 0.5 = center, 1 = right; the top edge
 * stays put. With r = 0 this is x + anchorX * (w - w2), y.
 */
export function anchoredOrigin(x: number, y: number, w: number, h: number, r: number, w2: number, h2: number, anchorX: number): { x: number; y: number } {
  const dx = (anchorX - 0.5) * (w - w2);
  const dy = (h2 - h) / 2;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  const cx = x + w / 2 + cos * dx - sin * dy;
  const cy = y + h / 2 + sin * dx + cos * dy;
  return { x: cx - w2 / 2, y: cy - h2 / 2 };
}

/** Alignment anchor of an auto-width box (left stays, center grows both ways, right grows leftwards). */
export function alignAnchor(textAlign: number): number {
  return textAlign === TextAlign.CENTER ? 0.5 : textAlign === TextAlign.RIGHT ? 1 : 0;
}
