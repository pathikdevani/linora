// Website generator (port of the POC's src/website.ts): a multi-page marketing site (one brand, many
// page types) as frames full of text, buttons, cards, image placeholders, tables, forms and footers.
// Each page is one CREATE_BULK block: a label text and the page frame under the parent, the page's
// layers inside the frame with frame-relative coordinates. Text nodes carry their content and font
// props with w/h from the bundled metrics (TextMeasurer). Diagonal strokes (check marks) are paths
// (connected strokes merge into one polyline) and vertical strokes thin rects, so the scene needs no rotation column (ADR 0024 website budget).
// The section functions below are the POC's, unchanged.

import { NodeKind, ROOT_ID, TextAlign, TextSizing, makeNodeId, type NodeId } from '@linorahq/shared';
import { lineHeightPx, textWidth, wrapLines } from '../text/measure.ts';
import { GenBlockWriter } from './blockWriter.ts';
import type { GenResult } from './shapes.ts';

function hexToRgba(hex: string, a = 255): number {
  const n = parseInt(hex, 16);
  return (((n >> 16) & 255) | (((n >> 8) & 255) << 8) | ((n & 255) << 16) | (a << 24)) >>> 0;
}

const W = 1440; // page width
const CW = 1200; // content width
const GUTTER = (W - CW) / 2;
const GAP_X = 240;
const GAP_Y = 360;

const C = {
  white: hexToRgba('FFFFFF'),
  ink: hexToRgba('0F172A'),
  body: hexToRgba('475569'),
  muted: hexToRgba('94A3B8'),
  border: hexToRgba('E2E8F0'),
  soft: hexToRgba('F8FAFC'),
  dark: hexToRgba('0B1120'),
  dark2: hexToRgba('1E293B'),
  star: hexToRgba('F59E0B'),
  code: hexToRgba('111827'),
  label: hexToRgba('6B7280'),
  glow: hexToRgba('FFFFFF', 28),
};
const THEMES = [
  ['4F46E5', 'EEF2FF'],
  ['0EA5E9', 'E0F2FE'],
  ['10B981', 'D1FAE5'],
  ['F43F5E', 'FFE4E6'],
  ['8B5CF6', 'EDE9FE'],
  ['F97316', 'FFEDD5'],
].map(([a, b]) => [hexToRgba(a), hexToRgba(b)] as const);
const PASTELS = [
  ['C7D2FE', '818CF8', 'EEF2FF'],
  ['BAE6FD', '38BDF8', 'F0F9FF'],
  ['BBF7D0', '4ADE80', 'F0FDF4'],
  ['FECDD3', 'FB7185', 'FFF1F2'],
  ['DDD6FE', 'A78BFA', 'F5F3FF'],
  ['FED7AA', 'FB923C', 'FFF7ED'],
  ['FDE68A', 'F59E0B', 'FFFBEB'],
  ['A5F3FC', '22D3EE', 'ECFEFF'],
].map((p) => p.map((h) => hexToRgba(h)));
const CODE_COLORS = ['C084FC', '7DD3FC', 'FDE68A', '86EFAC', 'E5E7EB', 'F9A8D4'].map((h) => hexToRgba(h));

const WORDS = (
  'team product design build ship faster work data cloud platform simple secure scale growth customer ' +
  'insight workflow modern launch create manage track share connect integrate automate deliver measure ' +
  'improve every project tool feature release update support global reliable powerful flexible open ' +
  'smart real time analytics report dashboard account plan pricing billing invoice payment developer api ' +
  'code deploy server network storage search content page site market brand story mission people culture ' +
  'value quality focus clear fast easy better best new your our with from into across without about more ' +
  'less than that this they them their will can help make keep run grow love need want use start today ' +
  'every day week month year hours minutes seconds and the for to of in on at by as is are be it you we'
).split(' ');
const NOUNS = 'teams products workflows insights projects releases customers ideas designs systems apps websites'.split(' ');
const ADJS = 'faster simpler smarter better modern powerful reliable beautiful secure flexible'.split(' ');
const VERBS = 'Build Ship Design Launch Scale Automate Track Manage Grow Connect'.split(' ');
const NAV = ['Product', 'Solutions', 'Pricing', 'Customers', 'Resources', 'Docs', 'Blog', 'Company'];
const BRANDS = ['Lumen', 'Northwind', 'Orbital', 'Fernway', 'Cobalt', 'Halcyon', 'Parallax', 'Tidewater'];
const FIRST = 'Ava Liam Maya Noah Emma Leo Zoe Ethan Aria Kai Nora Owen Ivy Lucas Mia Eli'.split(' ');
const LAST = 'Patel Chen Garcia Kim Novak Silva Okafor Rossi Tanaka Berg Haddad Moreau'.split(' ');
const ROLES = 'Head of Design,Product Manager,CTO,Founder,Engineering Lead,Marketing Director,Designer,VP Operations'.split(',');
const DEPTS = ['Engineering', 'Design', 'Marketing', 'Sales', 'Support', 'Operations'];
const CITIES = ['Remote', 'New York', 'London', 'Berlin', 'Singapore', 'Toronto', 'Bangalore', 'Sydney'];

type Rnd = () => number;

function mulberry32(seed: number): Rnd {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Collects one page of layers as doc nodes in a reusable block writer. */
class Builder {
  readonly out = new GenBlockWriter(4096);
  client = 1;
  counter = 1;
  /** Block ref of the current parent (0 = the block parent) and the next sibling key under it. */
  parentRef = 0;
  key = 0;
  /** Origin subtracted from coordinates (the page frame's top-left for its children). */
  ox = 0;
  oy = 0;

  private node(kind: number, x: number, y: number, w: number, h: number): number {
    const i = this.out.add(makeNodeId(this.client, this.counter++), kind, this.parentRef, this.key++);
    const o = this.out;
    o.x[i] = x - this.ox;
    o.y[i] = y - this.oy;
    o.w[i] = w;
    o.h[i] = h;
    return i;
  }

  rect(x: number, y: number, w: number, h: number, fill: number, radius = 0, stroke = 0, sw = 0): number {
    const i = this.node(NodeKind.RECT, x, y, w, h);
    this.out.fill[i] = fill;
    this.out.radius[i] = radius;
    if (stroke !== 0 && sw > 0) {
      this.out.stroke[i] = stroke;
      this.out.strokeWidth[i] = sw;
    }
    return i;
  }

  ellipse(x: number, y: number, w: number, h: number, fill: number, stroke = 0, sw = 0) {
    const i = this.node(NodeKind.ELLIPSE, x, y, w, h);
    this.out.fill[i] = fill;
    if (stroke !== 0 && sw > 0) {
      this.out.stroke[i] = stroke;
      this.out.strokeWidth[i] = sw;
    }
  }

  triangle(x: number, y: number, w: number, h: number, fill: number) {
    this.out.fill[this.node(NodeKind.POLYGON, x, y, w, h)] = fill;
  }

  star(x: number, y: number, s: number, fill: number) {
    this.out.fill[this.node(NodeKind.STAR, x, y, s, s)] = fill;
  }

  /** Horizontal: a line; vertical: a thin filled rect; diagonal: a 2-point path. */
  line(x0: number, y0: number, x1: number, y1: number, color: number, sw: number) {
    if (y0 === y1) {
      const i = this.node(NodeKind.LINE, Math.min(x0, x1), y0, Math.abs(x1 - x0), 0);
      this.out.stroke[i] = color;
      this.out.strokeWidth[i] = sw;
    } else if (x0 === x1) {
      this.out.fill[this.node(NodeKind.RECT, x0 - sw / 2, Math.min(y0, y1), sw, Math.abs(y1 - y0))] = color;
    } else {
      // continue the previous path when this stroke starts where it ended (check marks: 1 polyline)
      const o = this.out;
      const last = o.n - 1;
      const pts = last >= 0 ? o.points[last] : null;
      if (pts && o.stroke[last] === color && o.strokeWidth[last] === sw && o.parentRef[last] === this.parentRef) {
        const px = o.x[last] + this.ox;
        const py = o.y[last] + this.oy;
        if (Math.abs(px + pts[pts.length - 2] - x0) < 1e-3 && Math.abs(py + pts[pts.length - 1] - y0) < 1e-3) {
          const abs: number[] = [];
          for (let k = 0; k < pts.length; k += 2) abs.push(px + pts[k], py + pts[k + 1]);
          abs.push(x1, y1);
          this.setPath(last, abs);
          return;
        }
      }
      const i = this.node(NodeKind.PATH, 0, 0, 0, 0);
      o.stroke[i] = color;
      o.strokeWidth[i] = sw;
      this.setPath(i, [x0, y0, x1, y1]);
    }
  }

  /** Sets a path's box and box-relative points from absolute coordinates. */
  private setPath(i: number, abs: number[]) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < abs.length; k += 2) {
      minX = Math.min(minX, abs[k]);
      maxX = Math.max(maxX, abs[k]);
      minY = Math.min(minY, abs[k + 1]);
      maxY = Math.max(maxY, abs[k + 1]);
    }
    const pts = new Float32Array(abs.length);
    for (let k = 0; k < abs.length; k += 2) {
      pts[k] = abs[k] - minX;
      pts[k + 1] = abs[k + 1] - minY;
    }
    const o = this.out;
    o.x[i] = minX - this.ox;
    o.y[i] = minY - this.oy;
    o.w[i] = maxX - minX;
    o.h[i] = maxY - minY;
    o.points[i] = pts;
  }

  /** Resizes a rect created earlier (sidebars whose height is known only at the end). */
  setHeight(i: number, y: number, h: number) {
    this.out.y[i] = y - this.oy;
    this.out.h[i] = h;
  }

  width(s: string, size: number, bold = false): number {
    return textWidth(s, size, bold ? 700 : 400);
  }

  /** One text layer wrapped to maxW; returns the laid-out height (lines x lineHeight). */
  text(
    x: number,
    y: number,
    s: string,
    size: number,
    color: number,
    o: { bold?: boolean; maxW?: number; lh?: number; center?: boolean } = {},
  ): number {
    const weight = o.bold ? 700 : 400;
    const lh = o.lh ?? lineHeightPx(size, 0);
    const lines = wrapLines(s, size, weight, o.maxW ?? null);
    const h = lines.length * lh;
    if (!/[^ ]/.test(s)) return h;
    let w = 0;
    for (const l of lines) w = Math.max(w, this.width(l, size, o.bold));
    const bx = o.maxW ? x : o.center ? x - w / 2 : x;
    const i = this.node(NodeKind.TEXT, bx, y, o.maxW ?? w, h);
    const out = this.out;
    out.text[i] = s;
    out.fill[i] = color;
    out.fontSize[i] = size;
    out.fontWeight[i] = weight;
    out.lineHeight[i] = lh;
    out.textAlign[i] = o.center ? TextAlign.CENTER : TextAlign.LEFT;
    out.textSizing[i] = o.maxW ? TextSizing.AUTO_HEIGHT : TextSizing.AUTO_WIDTH;
    return h;
  }
}

interface Ctx {
  b: Builder;
  r: Rnd;
  x0: number; // page left
  cx: number; // content left
  theme: number;
  tint: number;
  brand: string;
}

const pick = <T>(r: Rnd, a: readonly T[]): T => a[(r() * a.length) | 0];
const int = (r: Rnd, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));

function words(r: Rnd, n: number): string {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(pick(r, WORDS));
  return out.join(' ');
}
function sentence(r: Rnd, lo = 8, hi = 18): string {
  return `${cap(words(r, int(r, lo, hi)))}.`;
}
function para(r: Rnd, lo: number, hi: number): string {
  const n = int(r, lo, hi);
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(sentence(r));
  return out.join(' ');
}
function title(r: Rnd, lo = 2, hi = 5): string {
  return cap(words(r, int(r, lo, hi)));
}
function headline(r: Rnd, brand: string): string {
  switch ((r() * 5) | 0) {
    case 0:
      return `${pick(r, VERBS)} ${pick(r, ADJS)} ${pick(r, NOUNS)} with ${brand}`;
    case 1:
      return `The ${pick(r, ADJS)} way to ${pick(r, VERBS).toLowerCase()} your ${pick(r, NOUNS)}`;
    case 2:
      return `${cap(pick(r, ADJS))} ${pick(r, NOUNS)} for modern teams`;
    case 3:
      return `${pick(r, VERBS)} ${pick(r, NOUNS)} in minutes, not months`;
    default:
      return `Everything you need to ${pick(r, VERBS).toLowerCase()} ${pick(r, NOUNS)}`;
  }
}
const person = (r: Rnd) => `${pick(r, FIRST)} ${pick(r, LAST)}`;

// ------------------------------------------------------------------ components

function button(c: Ctx, x: number, y: number, label: string, kind: 'primary' | 'secondary' | 'light' = 'primary', w = 0): number {
  const bw = w || Math.round(c.b.width(label, 16, true) + 48);
  if (kind === 'primary') c.b.rect(x, y, bw, 48, c.theme, 10);
  else if (kind === 'light') c.b.rect(x, y, bw, 48, C.white, 10);
  else c.b.rect(x, y, bw, 48, C.white, 10, C.border, 1);
  const tc = kind === 'primary' ? C.white : kind === 'light' ? c.theme : C.ink;
  c.b.text(x + (bw - c.b.width(label, 16, true)) / 2, y + 12, label, 16, tc, { bold: true, lh: 24 });
  return bw;
}

function image(c: Ctx, x: number, y: number, w: number, h: number, radius = 16) {
  const [bg, fg, light] = pick(c.r, PASTELS);
  const b = c.b;
  b.rect(x, y, w, h, bg, radius);
  const s = Math.min(w, h);
  b.ellipse(x + w * 0.68, y + h * 0.16, s * 0.18, s * 0.18, light);
  const m1 = Math.min(w * 0.5, h * 0.75);
  b.triangle(x + w * 0.1, y + h - m1 * 0.8, m1, m1 * 0.8, fg);
  const m2 = Math.min(w * 0.42, h * 0.6);
  b.triangle(x + w * 0.42, y + h - m2 * 0.7, m2, m2 * 0.7, light);
}

function check(c: Ctx, x: number, y: number, color: number, bg: number) {
  c.b.ellipse(x, y, 24, 24, bg);
  c.b.line(x + 7, y + 12.5, x + 10.5, y + 16, color, 2);
  c.b.line(x + 10.5, y + 16, x + 17, y + 8.5, color, 2);
}

function sectionHead(c: Ctx, y: number, center = true): number {
  const b = c.b;
  const eyebrow = title(c.r, 1, 2).toUpperCase();
  const x = c.cx;
  const mw = center ? CW : 720;
  y += b.text(x, y, eyebrow, 14, c.theme, { bold: true, lh: 24, center, maxW: mw }) + 12;
  y += b.text(center ? c.cx + 150 : x, y, headline(c.r, c.brand), 44, C.ink, { bold: true, lh: 52, center, maxW: center ? CW - 300 : 720 }) + 16;
  y += b.text(center ? c.cx + 240 : x, y, para(c.r, 1, 2), 18, C.body, { lh: 30, center, maxW: center ? CW - 480 : 640 });
  return y + 56;
}

// ------------------------------------------------------------------ sections

function nav(c: Ctx, y: number): number {
  const b = c.b;
  b.rect(c.cx, y + 24, 32, 32, c.theme, 8);
  b.rect(c.cx + 9, y + 33, 14, 14, C.white, 4);
  b.text(c.cx + 44, y + 24, c.brand, 22, C.ink, { bold: true, lh: 32 });
  let x = c.cx + 300;
  const first = (c.r() * NAV.length) | 0;
  for (let i = 0; i < 5; i++) {
    const t = NAV[(first + i) % NAV.length];
    b.text(x, y + 28, t, 16, C.body, { lh: 24 });
    x += b.width(t, 16) + 36;
  }
  b.text(c.cx + CW - 250, y + 28, 'Log in', 16, C.ink, { bold: true, lh: 24 });
  button(c, c.cx + CW - 148, y + 16, 'Get started', 'primary', 148);
  b.rect(c.x0, y + 79, W, 1, C.border);
  return y + 80;
}

function heroSplit(c: Ctx, y: number): number {
  const b = c.b;
  y += 96;
  const y0 = y;
  const pill = title(c.r, 2, 4);
  const pw = b.width(pill, 14, true) + 28;
  b.rect(c.cx, y, pw, 32, c.tint, 16);
  b.text(c.cx + 14, y + 4, pill, 14, c.theme, { bold: true, lh: 24 });
  y += 56;
  y += b.text(c.cx, y, headline(c.r, c.brand), 60, C.ink, { bold: true, maxW: 580, lh: 68 }) + 24;
  y += b.text(c.cx, y, para(c.r, 2, 3), 20, C.body, { maxW: 540, lh: 32 }) + 40;
  const bw = button(c, c.cx, y, 'Start free trial');
  button(c, c.cx + bw + 16, y, 'Book a demo', 'secondary');
  y += 48 + 32;
  for (let i = 0; i < 3; i++) b.ellipse(c.cx + i * 28, y, 40, 40, pick(c.r, PASTELS)[0], C.white, 3);
  b.text(c.cx + 112, y + 8, `Loved by ${int(c.r, 2, 90)},000+ ${pick(c.r, NOUNS)}`, 15, C.body, { lh: 24 });
  y += 40;
  image(c, c.cx + 640, y0, 560, 480, 24);
  return Math.max(y, y0 + 480) + 96;
}

function heroCenter(c: Ctx, y: number, withImage: boolean): number {
  const b = c.b;
  y += 112;
  y += b.text(c.cx, y, title(c.r, 1, 2).toUpperCase(), 14, c.theme, { bold: true, lh: 24, center: true, maxW: CW }) + 16;
  y += b.text(c.cx + 150, y, headline(c.r, c.brand), 64, C.ink, { bold: true, maxW: CW - 300, lh: 72, center: true }) + 24;
  y += b.text(c.cx + 240, y, para(c.r, 2, 3), 20, C.body, { maxW: CW - 480, lh: 32, center: true }) + 40;
  const w1 = Math.round(b.width('Get started', 16, true) + 48);
  const w2 = Math.round(b.width('Contact sales', 16, true) + 48);
  const bx = c.cx + (CW - w1 - w2 - 16) / 2;
  button(c, bx, y, 'Get started');
  button(c, bx + w1 + 16, y, 'Contact sales', 'secondary');
  y += 48;
  if (withImage) {
    y += 72;
    image(c, c.cx, y, CW, 560, 24);
    y += 560;
  }
  return y + 112;
}

function logos(c: Ctx, y: number): number {
  const b = c.b;
  y += 24;
  b.text(c.cx, y, `Trusted by ${int(c.r, 2, 40)},000+ teams worldwide`, 14, C.muted, { bold: true, lh: 24, center: true, maxW: CW });
  y += 48;
  for (let i = 0; i < 6; i++) {
    const x = c.cx + i * 200 + 24;
    b.ellipse(x, y + 4, 28, 28, C.muted);
    b.text(x + 38, y, pick(c.r, BRANDS) + (c.r() < 0.4 ? ' Inc' : ''), 22, C.muted, { bold: true, lh: 36 });
  }
  return y + 36 + 96;
}

function features(c: Ctx, y: number, rows: number): number {
  const b = c.b;
  y = sectionHead(c, y);
  const cw = (CW - 64) / 3;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < 3; col++) {
      const x = c.cx + col * (cw + 32);
      const yy = y + row * (300 + 32);
      b.rect(x, yy, cw, 300, C.white, 16, C.border, 1);
      b.rect(x + 32, yy + 32, 48, 48, c.tint, 12);
      b.ellipse(x + 46, yy + 46, 20, 20, c.theme);
      b.text(x + 32, yy + 104, title(c.r, 2, 4), 22, C.ink, { bold: true, lh: 30 });
      b.text(x + 32, yy + 146, para(c.r, 2, 2), 16, C.body, { maxW: cw - 64, lh: 26 });
    }
  }
  return y + rows * 332 + 96;
}

function split(c: Ctx, y: number, flip: boolean): number {
  const b = c.b;
  y += 64;
  const imgX = flip ? c.cx + CW - 560 : c.cx;
  const tx = flip ? c.cx : c.cx + 640;
  image(c, imgX, y, 560, 440, 20);
  let ty = y + 24;
  ty += b.text(tx, ty, title(c.r, 1, 2).toUpperCase(), 14, c.theme, { bold: true, lh: 24 }) + 12;
  ty += b.text(tx, ty, headline(c.r, c.brand), 40, C.ink, { bold: true, maxW: 540, lh: 48 }) + 16;
  ty += b.text(tx, ty, para(c.r, 2, 3), 18, C.body, { maxW: 540, lh: 30 }) + 24;
  for (let i = 0; i < 4; i++) {
    check(c, tx, ty + 2, c.theme, c.tint);
    b.text(tx + 40, ty, sentence(c.r, 4, 7), 16, C.ink, { lh: 28 });
    ty += 40;
  }
  return Math.max(y + 440, ty) + 64;
}

function stats(c: Ctx, y: number): number {
  const b = c.b;
  y += 48;
  b.rect(c.x0, y, W, 260, C.soft);
  b.rect(c.x0, y, W, 1, C.border);
  b.rect(c.x0, y + 259, W, 1, C.border);
  for (let i = 0; i < 4; i++) {
    const x = c.cx + i * 300;
    const v = pick(c.r, [`${int(c.r, 10, 99)}%`, `${int(c.r, 2, 50)}M+`, `${int(c.r, 2, 9)}x`, `$${int(c.r, 1, 90)}B`, `${int(c.r, 100, 999)}K`]);
    b.text(x, y + 72, v, 52, c.theme, { bold: true, lh: 64 });
    b.text(x, y + 144, words(c.r, int(c.r, 2, 4)), 16, C.body, { lh: 24, maxW: 240 });
  }
  return y + 260 + 48;
}

function testimonials(c: Ctx, y: number): number {
  const b = c.b;
  y = sectionHead(c, y + 64);
  const cw = (CW - 64) / 3;
  for (let i = 0; i < 3; i++) {
    const x = c.cx + i * (cw + 32);
    b.rect(x, y, cw, 340, C.soft, 16);
    for (let s = 0; s < 5; s++) b.star(x + 32 + s * 24, y + 32, 18, C.star);
    b.text(x + 32, y + 72, `"${para(c.r, 2, 2)}"`, 18, C.ink, { maxW: cw - 64, lh: 30 });
    b.ellipse(x + 32, y + 260, 48, 48, pick(c.r, PASTELS)[0]);
    b.text(x + 96, y + 260, person(c.r), 16, C.ink, { bold: true, lh: 24 });
    b.text(x + 96, y + 284, `${pick(c.r, ROLES)}, ${pick(c.r, BRANDS)}`, 14, C.muted, { lh: 22 });
  }
  return y + 340 + 112;
}

function pricing(c: Ctx, y: number): number {
  const b = c.b;
  y = sectionHead(c, y + 64);
  const cw = (CW - 64) / 3;
  const plans = ['Starter', 'Pro', 'Enterprise'];
  for (let i = 0; i < 3; i++) {
    const x = c.cx + i * (cw + 32);
    const hi = i === 1;
    const fg = hi ? C.white : C.ink;
    const sub = hi ? c.tint : C.body;
    b.rect(x, y, cw, 600, hi ? c.theme : C.white, 20, hi ? 0 : C.border, hi ? 0 : 1);
    b.text(x + 32, y + 32, plans[i], 20, fg, { bold: true, lh: 28 });
    const price = `$${[0, int(c.r, 12, 49), int(c.r, 79, 299)][i]}`;
    b.text(x + 32, y + 76, price, 56, fg, { bold: true, lh: 64 });
    b.text(x + 40 + b.width(price, 56, true), y + 108, '/month', 16, sub, { lh: 24 });
    b.text(x + 32, y + 156, sentence(c.r, 8, 14), 16, sub, { maxW: cw - 64, lh: 26 });
    button(c, x + 32, y + 228, i === 2 ? 'Contact sales' : 'Get started', hi ? 'light' : 'secondary', cw - 64);
    b.rect(x + 32, y + 308, cw - 64, 1, hi ? c.tint : C.border);
    for (let k = 0; k < 6; k++) {
      check(c, x + 32, y + 336 + k * 40, hi ? c.theme : c.theme, hi ? C.white : c.tint);
      b.text(x + 68, y + 334 + k * 40, cap(words(c.r, int(c.r, 3, 5))), 16, fg, { lh: 28 });
    }
  }
  return y + 600 + 112;
}

function table(c: Ctx, y: number): number {
  const b = c.b;
  b.text(c.cx, y, 'Compare plans', 32, C.ink, { bold: true, lh: 40 });
  y += 72;
  const cols = [0, 480, 720, 960];
  b.rect(c.cx, y, CW, 56, C.soft, 8);
  ['Feature', 'Starter', 'Pro', 'Enterprise'].forEach((h, i) =>
    b.text(c.cx + 24 + cols[i], y + 16, h, 14, C.label, { bold: true, lh: 24 }),
  );
  y += 56;
  const rows = int(c.r, 8, 14);
  for (let row = 0; row < rows; row++) {
    b.text(c.cx + 24, y + 18, cap(words(c.r, int(c.r, 2, 4))), 16, C.ink, { lh: 24 });
    for (let k = 1; k < 4; k++) {
      const v = c.r();
      if (v < 0.5) check(c, c.cx + 24 + cols[k], y + 18, c.theme, c.tint);
      else if (v < 0.7) b.line(c.cx + 30 + cols[k], y + 30, c.cx + 42 + cols[k], y + 30, C.muted, 2);
      else b.text(c.cx + 24 + cols[k], y + 18, pick(c.r, ['Unlimited', '10 GB', '100 GB', '5 seats', 'Custom', '24/7']), 16, C.body, { lh: 24 });
    }
    b.rect(c.cx, y + 59, CW, 1, C.border);
    y += 60;
  }
  return y + 112;
}

function faq(c: Ctx, y: number): number {
  const b = c.b;
  y += 64;
  b.text(c.cx, y, 'Frequently asked questions', 40, C.ink, { bold: true, lh: 48, center: true, maxW: CW });
  y += 104;
  const x = c.cx + 200;
  const w = CW - 400;
  for (let i = 0; i < 7; i++) {
    b.text(x, y + 24, `${sentence(c.r, 5, 10).slice(0, -1)}?`, 18, C.ink, { bold: true, lh: 28, maxW: w - 60 });
    b.line(x + w - 24, y + 38, x + w - 8, y + 38, C.ink, 2);
    if (i !== 0) b.line(x + w - 16, y + 30, x + w - 16, y + 46, C.ink, 2);
    y += 76;
    if (i === 0) y += b.text(x, y - 12, para(c.r, 2, 3), 16, C.body, { maxW: w - 60, lh: 26 }) + 12;
    b.rect(x, y, w, 1, C.border);
  }
  return y + 112;
}

function blogGrid(c: Ctx, y: number, rows: number): number {
  const b = c.b;
  y += 64;
  b.text(c.cx, y, 'Latest from the blog', 40, C.ink, { bold: true, lh: 48 });
  b.text(c.cx + CW - 100, y + 14, 'View all', 16, c.theme, { bold: true, lh: 24 });
  y += 96;
  const cw = (CW - 64) / 3;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < 3; col++) {
      const x = c.cx + col * (cw + 32);
      const yy = y + row * 520;
      image(c, x, yy, cw, 240, 16);
      const tag = pick(c.r, ['Product', 'Engineering', 'Design', 'Company', 'Guides', 'News']);
      b.rect(x, yy + 264, b.width(tag, 12, true) + 20, 26, c.tint, 13);
      b.text(x + 10, yy + 267, tag, 12, c.theme, { bold: true, lh: 20 });
      b.text(x, yy + 306, title(c.r, 5, 9), 22, C.ink, { bold: true, maxW: cw, lh: 30 });
      b.text(x, yy + 376, sentence(c.r, 14, 22), 16, C.body, { maxW: cw, lh: 26 });
      b.ellipse(x, yy + 460, 32, 32, pick(c.r, PASTELS)[0]);
      b.text(x + 44, yy + 464, person(c.r), 14, C.ink, { bold: true, lh: 22 });
      b.text(x + 180, yy + 464, `${pick(c.r, ['Jan', 'Mar', 'May', 'Jul', 'Sep', 'Nov'])} ${int(c.r, 1, 28)}, 2026`, 14, C.muted, { lh: 22 });
    }
  }
  return y + rows * 520 + 64;
}

function article(c: Ctx, y: number, x: number, w: number, center: boolean): number {
  const b = c.b;
  y += 96;
  const tag = pick(c.r, ['Engineering', 'Design', 'Product', 'Guides']);
  b.text(x, y, tag.toUpperCase(), 14, c.theme, { bold: true, lh: 24, center, maxW: w });
  y += 40;
  y += b.text(x, y, title(c.r, 6, 11), 48, C.ink, { bold: true, maxW: w, lh: 58, center }) + 32;
  b.ellipse(center ? x + w / 2 - 110 : x, y, 40, 40, pick(c.r, PASTELS)[0]);
  b.text((center ? x + w / 2 - 110 : x) + 52, y + 8, `${person(c.r)}  -  ${int(c.r, 3, 14)} min read`, 15, C.body, { lh: 24 });
  y += 80;
  image(c, x, y, w, Math.round(w * 0.55), 16);
  y += Math.round(w * 0.55) + 56;
  const blocks = int(c.r, 9, 14);
  for (let i = 0; i < blocks; i++) {
    const v = c.r();
    if (v < 0.18) {
      y += 16;
      y += b.text(x, y, title(c.r, 3, 6), 28, C.ink, { bold: true, maxW: w, lh: 36 }) + 16;
    } else if (v < 0.26) {
      b.rect(x, y, 4, 120, c.theme, 2);
      y += Math.max(120, b.text(x + 32, y + 4, `"${sentence(c.r, 14, 22)}"`, 22, C.ink, { maxW: w - 32, lh: 34 })) + 32;
    } else if (v < 0.33) {
      image(c, x, y, w, Math.round(w * 0.5), 12);
      y += Math.round(w * 0.5) + 40;
    } else if (v < 0.42) {
      y = code(c, x, y, w) + 32;
    } else if (v < 0.5) {
      for (let k = 0; k < 4; k++) {
        b.ellipse(x + 8, y + 12, 6, 6, C.ink);
        y += b.text(x + 28, y, sentence(c.r, 6, 14), 18, C.body, { maxW: w - 28, lh: 30 }) + 6;
      }
      y += 24;
    } else {
      y += b.text(x, y, para(c.r, 3, 6), 18, C.body, { maxW: w, lh: 32 }) + 28;
    }
  }
  return y + 64;
}

function code(c: Ctx, x: number, y: number, w: number): number {
  const b = c.b;
  const lines = int(c.r, 5, 10);
  const h = lines * 26 + 48;
  b.rect(x, y, w, h, C.code, 12);
  for (let i = 0; i < lines; i++) {
    let px = x + 24 + int(c.r, 0, 2) * 20;
    const n = int(c.r, 2, 6);
    for (let k = 0; k < n; k++) {
      const tok = pick(c.r, ['const', 'await', 'return', 'client', '.query(', 'items', '=>', '{', '}', 'true', '"id"', 'fetch(', 'import', 'export']);
      b.text(px, y + 24 + i * 26, tok, 14, pick(c.r, CODE_COLORS), { lh: 26 });
      px += b.width(tok, 14) + 9;
    }
  }
  return y + h;
}

function team(c: Ctx, y: number): number {
  const b = c.b;
  y = sectionHead(c, y + 64);
  const cw = (CW - 96) / 4;
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 4; col++) {
      const x = c.cx + col * (cw + 32);
      const yy = y + row * 300;
      b.ellipse(x + cw / 2 - 64, yy, 128, 128, pick(c.r, PASTELS)[0]);
      b.text(x, yy + 152, person(c.r), 18, C.ink, { bold: true, lh: 26, center: true, maxW: cw });
      b.text(x, yy + 180, pick(c.r, ROLES), 14, C.muted, { lh: 22, center: true, maxW: cw });
    }
  }
  return y + 600 + 64;
}

function jobs(c: Ctx, y: number): number {
  const b = c.b;
  y += 64;
  b.text(c.cx, y, 'Open positions', 40, C.ink, { bold: true, lh: 48 });
  y += 96;
  const n = int(c.r, 6, 10);
  for (let i = 0; i < n; i++) {
    b.rect(c.cx, y, CW, 96, C.white, 12, C.border, 1);
    b.text(c.cx + 32, y + 22, `${pick(c.r, ['Senior', 'Staff', 'Lead', ''])} ${pick(c.r, ['Product Designer', 'Frontend Engineer', 'Data Scientist', 'Account Executive', 'Support Specialist', 'Platform Engineer'])}`.trim(), 18, C.ink, { bold: true, lh: 26 });
    b.text(c.cx + 32, y + 52, `${pick(c.r, DEPTS)}  -  ${pick(c.r, CITIES)}  -  Full time`, 15, C.muted, { lh: 22 });
    b.text(c.cx + CW - 110, y + 36, 'Apply', 16, c.theme, { bold: true, lh: 24 });
    b.line(c.cx + CW - 52, y + 48, c.cx + CW - 40, y + 48, c.theme, 2);
    y += 112;
  }
  return y + 96;
}

function contact(c: Ctx, y: number): number {
  const b = c.b;
  y += 112;
  const y0 = y;
  y += b.text(c.cx, y, 'Get in touch', 56, C.ink, { bold: true, lh: 64 }) + 24;
  y += b.text(c.cx, y, para(c.r, 2, 3), 18, C.body, { maxW: 480, lh: 30 }) + 48;
  for (const t of ['hello@' + c.brand.toLowerCase() + '.com', '+1 (555) 010-2030', `${int(c.r, 10, 900)} Market Street, ${pick(c.r, CITIES)}`]) {
    b.ellipse(c.cx, y, 44, 44, c.tint);
    b.ellipse(c.cx + 15, y + 15, 14, 14, c.theme);
    b.text(c.cx + 64, y + 10, t, 17, C.ink, { lh: 24 });
    y += 68;
  }
  const fx = c.cx + 640;
  let fy = y0;
  b.rect(fx, fy, 560, 680, C.white, 20, C.border, 1);
  fy += 40;
  for (const [label, h] of [
    ['Full name', 48],
    ['Work email', 48],
    ['Company', 48],
    ['Message', 140],
  ] as const) {
    b.text(fx + 40, fy, label, 14, C.ink, { bold: true, lh: 20 });
    b.rect(fx + 40, fy + 28, 480, h, C.white, 8, C.border, 1);
    b.text(fx + 56, fy + 40, label === 'Message' ? 'Tell us about your project' : words(c.r, 2), 16, C.muted, { lh: 24 });
    fy += h + 60;
  }
  button(c, fx + 40, fy, 'Send message', 'primary', 480);
  return Math.max(y, y0 + 680) + 112;
}

function docs(c: Ctx, y: number): number {
  const b = c.b;
  const side = b.rect(c.x0, y, 300, 100, C.soft);
  let sy = y + 40;
  for (let g = 0; g < 5; g++) {
    b.text(c.x0 + 40, sy, title(c.r, 1, 2).toUpperCase(), 12, C.muted, { bold: true, lh: 20 });
    sy += 32;
    const n = int(c.r, 4, 8);
    for (let k = 0; k < n; k++) {
      const active = g === 1 && k === 2;
      if (active) b.rect(c.x0 + 24, sy - 6, 252, 34, c.tint, 8);
      b.text(c.x0 + 40, sy, title(c.r, 1, 3), 15, active ? c.theme : C.body, { lh: 22, bold: active });
      sy += 34;
    }
    sy += 16;
  }
  const end = article(c, y - 40, c.x0 + 380, 760, false);
  const h = Math.max(end, sy) - y;
  b.setHeight(side, y, h);
  return y + h;
}

function cta(c: Ctx, y: number): number {
  const b = c.b;
  y += 64;
  b.rect(c.cx, y, CW, 340, c.theme, 28);
  b.ellipse(c.cx + 40, y + 170, 140, 140, C.glow);
  b.ellipse(c.cx + CW - 220, y + 24, 180, 180, C.glow);
  b.text(c.cx + 150, y + 72, headline(c.r, c.brand), 44, C.white, { bold: true, lh: 52, center: true, maxW: CW - 300 });
  b.text(c.cx + 250, y + 196, sentence(c.r, 8, 14), 18, c.tint, { lh: 28, center: true, maxW: CW - 500 });
  const bw = Math.round(b.width('Start for free', 16, true) + 48);
  button(c, c.cx + (CW - bw) / 2, y + 256, 'Start for free', 'light');
  return y + 340 + 112;
}

function footer(c: Ctx, y: number): number {
  const b = c.b;
  const h = 440;
  b.rect(c.x0, y, W, h, C.dark);
  b.rect(c.cx, y + 72, 32, 32, c.theme, 8);
  b.text(c.cx + 44, y + 72, c.brand, 22, C.white, { bold: true, lh: 32 });
  b.text(c.cx, y + 124, sentence(c.r, 8, 12), 14, C.muted, { maxW: 300, lh: 22 });
  for (let col = 0; col < 4; col++) {
    const x = c.cx + 480 + col * 180;
    b.text(x, y + 72, ['Product', 'Company', 'Resources', 'Legal'][col], 14, C.white, { bold: true, lh: 22 });
    for (let k = 0; k < 5; k++) b.text(x, y + 112 + k * 34, title(c.r, 1, 2), 14, C.muted, { lh: 22 });
  }
  b.rect(c.cx, y + 340, CW, 1, C.dark2);
  b.text(c.cx, y + 372, `(c) 2026 ${c.brand} Inc. All rights reserved.`, 14, C.muted, { lh: 22 });
  for (let k = 0; k < 4; k++) b.ellipse(c.cx + CW - 32 - k * 48, y + 366, 32, 32, C.dark2);
  return y + h;
}

// ------------------------------------------------------------------ pages

type Section = (c: Ctx, y: number) => number;
const PAGE_TYPES: [string, number, Section[]][] = [
  ['Home', 1, [heroSplit, logos, (c, y) => features(c, y, 2), (c, y) => split(c, y, false), (c, y) => split(c, y, true), stats, testimonials, pricing, faq, cta]],
  ['Product', 3, [heroSplit, (c, y) => features(c, y, 1), (c, y) => split(c, y, false), (c, y) => split(c, y, true), (c, y) => split(c, y, false), testimonials, cta]],
  ['Pricing', 1, [(c, y) => heroCenter(c, y, false), pricing, table, faq, cta]],
  ['About', 1, [(c, y) => heroCenter(c, y, true), stats, (c, y) => split(c, y, false), team, cta]],
  ['Blog', 2, [(c, y) => heroCenter(c, y, false), (c, y) => blogGrid(c, y, 3), cta]],
  ['Article', 5, [(c, y) => article(c, y, c.cx + 240, 720, true), (c, y) => blogGrid(c, y, 1), cta]],
  ['Docs', 4, [docs]],
  ['Careers', 1, [(c, y) => heroCenter(c, y, true), stats, (c, y) => features(c, y, 1), jobs, cta]],
  ['Customers', 1, [(c, y) => heroCenter(c, y, false), logos, testimonials, (c, y) => blogGrid(c, y, 2), cta]],
  ['Contact', 1, [contact, faq]],
];
const TOTAL_WEIGHT = PAGE_TYPES.reduce((s, t) => s + t[1], 0);

function pageType(r: Rnd, i: number) {
  if (i === 0) return PAGE_TYPES[0];
  let v = r() * TOTAL_WEIGHT;
  for (const t of PAGE_TYPES) if ((v -= t[1]) < 0) return t;
  return PAGE_TYPES[PAGE_TYPES.length - 1];
}

export interface SiteOptions {
  /** Author clientId (ids are makeNodeId(client, firstCounter + i)). */
  client: number;
  firstCounter?: number;
  seed?: number;
  /** Parent of the pages (default: the page root) and the sequential key index of the first one. */
  parent?: NodeId;
  firstKey?: number;
  /** Top-left of the site. */
  ox?: number;
  oy?: number;
}

export interface SiteResult extends GenResult {
  /** Page-frame boxes in parent space. */
  pages: { x: number; y: number; w: number; h: number }[];
}

/** `n` website pages (one CREATE_BULK block each: a label text + the page frame and its layers). */
export function generateSite(n: number, opts: SiteOptions): SiteResult {
  const ox = opts.ox ?? 0;
  const oy = opts.oy ?? 0;
  const parent = opts.parent ?? ROOT_ID;
  const r = mulberry32((opts.seed ?? 1) * 2654435761);
  const [theme, tint] = THEMES[(r() * THEMES.length) | 0];
  const brand = pick(r, BRANDS);
  // pages average ~5000 tall: pick the column count that makes the whole site roughly square
  const cols = Math.max(1, Math.round(Math.sqrt((n * (5000 + GAP_Y)) / (W + GAP_X))));
  const b = new Builder();
  b.client = opts.client;
  b.counter = opts.firstCounter ?? 1;
  let rootKey = opts.firstKey ?? 0;
  const blocks: Uint8Array[] = [];
  const pages: { x: number; y: number; w: number; h: number }[] = [];
  let nodes = 0;
  let rowY = oy;
  let rowH = 0;
  for (let i = 0; i < n; i++) {
    const col = i % cols;
    if (col === 0 && i > 0) {
      rowY += rowH + GAP_Y;
      rowH = 0;
    }
    const x0 = ox + col * (W + GAP_X);
    const [typeName, , sections] = pageType(r, i);
    const name = `${typeName} ${i + 1}`;
    b.out.reset();
    // label and frame are children of the block parent
    b.parentRef = 0;
    b.ox = 0;
    b.oy = 0;
    b.key = rootKey;
    b.text(x0, rowY - 52, name, 32, C.label, { lh: 40 });
    const frame = b.rect(x0, rowY, W, 100, C.white);
    b.out.kind[frame] = NodeKind.FRAME;
    b.out.name[frame] = name;
    rootKey = b.key;
    // page layers: children of the frame, frame-relative
    b.parentRef = frame + 1;
    b.key = 0;
    b.ox = x0;
    b.oy = rowY;
    const c: Ctx = { b, r, x0, cx: x0 + GUTTER, theme, tint, brand };
    let y = nav(c, rowY);
    for (const s of sections) y = s(c, y);
    y = footer(c, y);
    const h = y - rowY;
    b.out.h[frame] = h;
    rowH = Math.max(rowH, h);
    pages.push({ x: x0, y: rowY, w: W, h });
    nodes += b.out.n;
    blocks.push(b.out.finish(parent));
  }
  return {
    blocks,
    nodes,
    nextCounter: b.counter,
    nextKey: rootKey,
    bounds: { x: ox, y: oy - 60, w: Math.min(n, cols) * (W + GAP_X) - GAP_X, h: rowY + rowH - (oy - 60) },
    pages,
  };
}
