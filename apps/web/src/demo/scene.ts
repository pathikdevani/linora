// The demo's starting scene (ADR 0404): three sample frames on the first page, so the canvas is not empty on
// open. Every layer is a real node committed through the session, so it can be selected, edited and deleted.
// The commit is not undoable: the first undo should never wipe the scene. Text is ASCII only (the bundled
// font's atlas range, ADR 0014) and its boxes are measured like the text tool does.

import { createTextMeasurer, keyBetween } from '@linorahq/doc';
import { NodeKind, OpKind, Prop, ROOT_ID, TextSizing, hexToColor, type DocSession, type NodeId, type Op, type PropValue } from '@linorahq/shared';

const measurer = createTextMeasurer();

function color(hex: string): number {
  const c = hexToColor(hex);
  if (c === null) throw new Error(`bad color ${hex}`);
  return c;
}

const INK = '#1e1e1e';
const MUTED = '#6b6b6b';
const BLUE = '#0d99ff';
const PURPLE = '#a259ff';
const GREEN = '#0acf83';
const RED = '#f24822';
const YELLOW = '#ffcd29';
const SKY = '#1abcfe';

interface TextStyle {
  size: number;
  bold?: boolean;
  color?: string;
  /** Wrap at this width (auto height); omitted = one line, auto width. */
  width?: number;
}

/** Collects CREATE ops with fresh session ids and increasing sibling keys per parent. */
class SceneBuilder {
  readonly ops: Op[] = [];
  private readonly session: DocSession;
  private readonly lastKey = new Map<NodeId, string>();

  constructor(session: DocSession) {
    this.session = session;
  }

  private add(kind: NodeKind, parent: NodeId, props: PropValue[]): NodeId {
    const id = this.session.newId();
    const key = keyBetween(this.lastKey.get(parent) ?? null, null);
    this.lastKey.set(parent, key);
    this.ops.push({ k: OpKind.CREATE, id, kind, parent, key, props });
    return id;
  }

  private box(x: number, y: number, w: number, h: number, name?: string): PropValue[] {
    const props: PropValue[] = [
      { p: Prop.X, v: x },
      { p: Prop.Y, v: y },
      { p: Prop.W, v: w },
      { p: Prop.H, v: h },
    ];
    if (name) props.push({ p: Prop.NAME, v: name });
    return props;
  }

  frame(name: string, x: number, y: number, w: number, h: number, fill = '#ffffff'): NodeId {
    return this.add(NodeKind.FRAME, ROOT_ID, [...this.box(x, y, w, h, name), { p: Prop.FILL, v: color(fill) }, { p: Prop.CLIP_CONTENT, v: true }]);
  }

  rect(parent: NodeId, x: number, y: number, w: number, h: number, fill: string, radius = 0, name?: string): NodeId {
    const props = [...this.box(x, y, w, h, name), { p: Prop.FILL, v: color(fill) }];
    if (radius) props.push({ p: Prop.CORNER_RADIUS, v: radius });
    return this.add(NodeKind.RECT, parent, props);
  }

  shape(kind: NodeKind, parent: NodeId, x: number, y: number, w: number, h: number, fill: string, rotation = 0): NodeId {
    const props = [...this.box(x, y, w, h), { p: Prop.FILL, v: color(fill) }];
    if (rotation) props.push({ p: Prop.ROTATION, v: rotation });
    return this.add(kind, parent, props);
  }

  /** A horizontal line or arrow from (x, y), `w` long. */
  line(kind: NodeKind, parent: NodeId, x: number, y: number, w: number, stroke: string, width: number): NodeId {
    return this.add(kind, parent, [...this.box(x, y, w, 0), { p: Prop.STROKE, v: color(stroke) }, { p: Prop.STROKE_WIDTH, v: width }]);
  }

  /** A pencil path through `pts` (x0, y0, x1, y1, ...), in the parent's space. */
  path(parent: NodeId, pts: number[], stroke: string, width: number): NodeId {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < pts.length; i += 2) {
      minX = Math.min(minX, pts[i]);
      maxX = Math.max(maxX, pts[i]);
      minY = Math.min(minY, pts[i + 1]);
      maxY = Math.max(maxY, pts[i + 1]);
    }
    const rel = Float32Array.from(pts, (v, i) => (i % 2 ? v - minY : v - minX));
    return this.add(NodeKind.PATH, parent, [...this.box(minX, minY, maxX - minX, maxY - minY), { p: Prop.POINTS, v: rel }, { p: Prop.STROKE, v: color(stroke) }, { p: Prop.STROKE_WIDTH, v: width }]);
  }

  text(parent: NodeId, x: number, y: number, text: string, style: TextStyle): NodeId {
    const weight = style.bold ? 700 : 400;
    const m = measurer.measure(text, style.size, weight, 0, style.width ?? null);
    const props: PropValue[] = [
      ...this.box(x, y, style.width ?? m.w, m.h),
      { p: Prop.TEXT, v: text },
      { p: Prop.FONT_SIZE, v: style.size },
      { p: Prop.FILL, v: color(style.color ?? INK) },
    ];
    if (style.bold) props.push({ p: Prop.FONT_WEIGHT, v: weight });
    if (style.width !== undefined) props.push({ p: Prop.TEXT_SIZING, v: TextSizing.AUTO_HEIGHT });
    return this.add(NodeKind.TEXT, parent, props);
  }
}

const TIPS = [
  'Draw with the toolbar, or press R, O, L, P, F or T',
  'Click to select, drag to move, Shift+click to select more',
  'Scroll to pan, Ctrl or Cmd + scroll to zoom, Shift+1 to fit everything',
  'Undo with Ctrl or Cmd + Z, redo with Shift + Ctrl or Cmd + Z',
  'Feel the speed: load 1M shapes or a 100-page website from the bar above',
];

/** The Welcome frame's page-space box: the camera opens on it, so its text is legible. */
export const WELCOME_BOX = { minX: 0, minY: 0, maxX: 960, maxY: 640 };

function welcome(b: SceneBuilder): void {
  const f = b.frame('Welcome', WELCOME_BOX.minX, WELCOME_BOX.minY, WELCOME_BOX.maxX - WELCOME_BOX.minX, WELCOME_BOX.maxY - WELCOME_BOX.minY);
  b.shape(NodeKind.ELLIPSE, f, 56, 56, 28, 28, PURPLE);
  b.rect(f, 92, 56, 28, 28, SKY, 8);
  b.shape(NodeKind.STAR, f, 128, 54, 32, 32, GREEN);
  b.shape(NodeKind.POLYGON, f, 168, 56, 28, 28, RED);
  b.text(f, 56, 112, 'Welcome to Linora', { size: 44, bold: true });
  b.text(f, 56, 180, 'A fast, open-source design tool. This demo runs entirely in your browser: nothing is saved and nothing leaves this tab.', { size: 18, color: MUTED, width: 760 });
  b.text(f, 56, 262, 'TRY THIS', { size: 13, bold: true, color: BLUE });
  const dots = [BLUE, PURPLE, GREEN, RED, YELLOW];
  TIPS.forEach((tip, i) => {
    const y = 296 + i * 38;
    b.shape(NodeKind.ELLIPSE, f, 58, y + 7, 10, 10, dots[i]);
    b.text(f, 82, y, tip, { size: 17 });
  });
  b.line(NodeKind.LINE, f, 56, 520, 848, '#e6e6e6', 1);
  b.text(f, 56, 544, 'Every layer here is a real node: select it, restyle it in the Design panel, or delete it.', { size: 14, color: MUTED, width: 848 });
}

function mobile(b: SceneBuilder): void {
  const f = b.frame('Mobile app', 1060, 0, 390, 844);
  b.text(f, 24, 60, 'Good morning', { size: 14, color: MUTED });
  b.text(f, 24, 82, 'Plan your trip', { size: 28, bold: true });
  b.shape(NodeKind.ELLIPSE, f, 322, 64, 44, 44, PURPLE);
  b.rect(f, 24, 140, 342, 48, '#f2f2f2', 12, 'Search');
  b.text(f, 44, 154, 'Search destinations', { size: 15, color: '#8a8a8a' });

  // card 1: lake and mountains
  b.rect(f, 24, 212, 342, 200, SKY, 16, 'Photo');
  b.shape(NodeKind.ELLIPSE, f, 284, 236, 48, 48, YELLOW);
  b.shape(NodeKind.POLYGON, f, 40, 280, 180, 132, '#0b8f5b');
  b.shape(NodeKind.POLYGON, f, 150, 300, 200, 112, GREEN);
  b.text(f, 24, 428, 'Lake Bled, Slovenia', { size: 18, bold: true });
  for (let i = 0; i < 5; i++) b.shape(NodeKind.STAR, f, 24 + i * 20, 458, 16, 16, YELLOW);
  b.text(f, 132, 456, '4.9 (2,310 reviews)', { size: 14, color: MUTED });

  // card 2: desert
  b.rect(f, 24, 500, 342, 200, '#ff7262', 16, 'Photo');
  b.shape(NodeKind.ELLIPSE, f, 56, 524, 56, 56, '#fff3c4');
  b.shape(NodeKind.POLYGON, f, 120, 584, 220, 116, '#ffb199');
  b.text(f, 24, 716, 'Wadi Rum, Jordan', { size: 18, bold: true });

  // tab bar
  b.rect(f, 0, 768, 390, 76, '#ffffff', 0, 'Tab bar');
  b.line(NodeKind.LINE, f, 0, 768, 390, '#e6e6e6', 1);
  b.shape(NodeKind.ELLIPSE, f, 52, 790, 24, 24, BLUE);
  b.rect(f, 136, 790, 24, 24, '#c4c4c4', 6);
  b.shape(NodeKind.STAR, f, 220, 789, 26, 26, '#c4c4c4');
  b.shape(NodeKind.ELLIPSE, f, 306, 790, 24, 24, '#c4c4c4');
}

function shapes(b: SceneBuilder): void {
  const f = b.frame('Shapes', 1550, 0, 600, 640, '#fafafa');
  b.text(f, 40, 40, 'Shapes', { size: 28, bold: true });
  b.text(f, 40, 84, 'Rectangles, ellipses, polygons, stars, lines, arrows, pencil paths, text and frames.', { size: 15, color: MUTED, width: 520 });
  b.rect(f, 40, 160, 150, 150, RED, 24);
  b.shape(NodeKind.ELLIPSE, f, 225, 160, 150, 150, YELLOW);
  b.shape(NodeKind.POLYGON, f, 410, 160, 150, 150, GREEN);
  b.shape(NodeKind.STAR, f, 40, 345, 150, 150, PURPLE, 0.2);
  b.rect(f, 225, 345, 150, 150, BLUE, 75);
  b.shape(NodeKind.ELLIPSE, f, 410, 370, 150, 100, SKY);
  b.line(NodeKind.ARROW, f, 40, 548, 220, INK, 3);
  const wave: number[] = [];
  for (let i = 0; i <= 40; i++) wave.push(300 + i * 6.5, 548 + Math.sin(i / 3) * 22);
  b.path(f, wave, PURPLE, 4);
}

/** Commits the sample frames on `session`'s page (one batch, not undoable). Returns the rejected op count. */
export function addSampleScene(session: DocSession): number {
  const b = new SceneBuilder(session);
  welcome(b);
  mobile(b);
  shapes(b);
  return session.commit(b.ops, { undoable: false, label: 'Sample scene' }).rejected.length;
}
