// Property model. See docs/decisions/0004-node-ids-and-property-model.md.
//
// A node is (id, kind, parent+key, props). Each prop has a numeric id and a fixed value type; ops
// carry (propId, typed value) and the wire encodes the value type next to every value, so a peer
// can skip and preserve props it does not know. New features (layout, effects, components) add prop
// ids in reserved ranges with existing value types: no protocol change, no migration.
//
// Coordinates: parent-relative. x/y = top-left of the unrotated box in the parent's coordinate
// space; rotation is about the box center, radians, clockwise in y-down space (engine convention).
// Lines/arrows: w = length, h = 0, rotation = direction p0 -> p1. Colors: RGBA8 packed little-endian
// (R | G<<8 | B<<16 | A<<24), same as the engine.

import { NodeKind } from './node-kinds.ts';

export const ValueType = {
  F32: 1,
  F64: 2,
  /** Unsigned 32-bit (colors). */
  U32: 3,
  BOOL: 4,
  /** Signed integer / enum, zigzag varint on the wire. */
  I32: 5,
  STRING: 6,
  BYTES: 7,
  NODE_REF: 8,
  /** { parent: NodeId, key: string } - parent and fractional sibling key, written atomically. */
  PARENT_INDEX: 9,
  F32_ARRAY: 10,
} as const;
export type ValueType = (typeof ValueType)[keyof typeof ValueType];

export const Prop = {
  // --- structure / meta (1-7)
  PARENT_INDEX: 1,
  NAME: 2,
  VISIBLE: 3,
  LOCKED: 4,
  // --- geometry (8-15)
  X: 8,
  Y: 9,
  W: 10,
  H: 11,
  ROTATION: 12,
  // --- paint (16-23)
  OPACITY: 16,
  FILL: 17,
  STROKE: 18,
  STROKE_WIDTH: 19,
  CORNER_RADIUS: 20,
  // --- container (24-27)
  CLIP_CONTENT: 24,
  // --- vector (28-31)
  POINTS: 28,
  // --- text (32-47)
  TEXT: 32,
  FONT_SIZE: 33,
  FONT_WEIGHT: 34,
  TEXT_ALIGN: 35,
  LINE_HEIGHT: 36,
  TEXT_SIZING: 37,
} as const;
export type KnownPropId = (typeof Prop)[keyof typeof Prop];
/** Any prop id, including reserved/unknown ones a peer must preserve. */
export type PropId = number;

/** Reserved for the future layout module (flex/grid style fields: LAYOUT_PROP_BASE + field index). */
export const LAYOUT_PROP_BASE = 64;
export const LAYOUT_PROP_END = 127;
/** Reserved for later features (effects, multiple fills, constraints, components, images). */
export const EXT_PROP_BASE = 128;
export const MAX_PROP_ID = 1023;

export const TextAlign = { LEFT: 0, CENTER: 1, RIGHT: 2 } as const;
export type TextAlign = (typeof TextAlign)[keyof typeof TextAlign];

/** Text box sizing: AUTO_WIDTH grows with content (no wrap), AUTO_HEIGHT wraps at w, FIXED clips. */
export const TextSizing = { AUTO_WIDTH: 0, AUTO_HEIGHT: 1, FIXED: 2 } as const;
export type TextSizing = (typeof TextSizing)[keyof typeof TextSizing];

/** Bit set of node kinds (bit = kind value). */
export type KindMask = number;
export function kindMask(...kinds: NodeKind[]): KindMask {
  let m = 0;
  for (const k of kinds) m |= 1 << k;
  return m;
}
export function maskHas(m: KindMask, k: NodeKind): boolean {
  return (m & (1 << k)) !== 0;
}

const K = NodeKind;
const ALL: KindMask = kindMask(K.RECT, K.ELLIPSE, K.LINE, K.ARROW, K.POLYGON, K.STAR, K.PATH, K.TEXT, K.FRAME, K.PAGE, K.GROUP);
const NOT_PAGE: KindMask = ALL & ~kindMask(K.PAGE);
const BOXED: KindMask = kindMask(K.RECT, K.ELLIPSE, K.POLYGON, K.STAR, K.FRAME);
const STROKED: KindMask = kindMask(K.RECT, K.ELLIPSE, K.LINE, K.ARROW, K.POLYGON, K.STAR, K.PATH, K.FRAME);

export interface PropInfo {
  id: KnownPropId;
  /** JSON / MCP field name. */
  name: string;
  type: ValueType;
  /** Value when absent. Snapshots omit props equal to their default. */
  default: number | boolean | string | null;
  /** Kinds that may carry this prop; writes to other kinds are rejected (NOT_ALLOWED). */
  kinds: KindMask;
  min?: number;
  max?: number;
  doc: string;
}

export const PROP_INFO: Readonly<Record<KnownPropId, PropInfo>> = {
  [Prop.PARENT_INDEX]: { id: Prop.PARENT_INDEX, name: 'parent', type: ValueType.PARENT_INDEX, default: null, kinds: NOT_PAGE, doc: 'Parent node id + fractional sibling key (paint/flow order).' },
  [Prop.NAME]: { id: Prop.NAME, name: 'name', type: ValueType.STRING, default: '', kinds: ALL, doc: 'Layer name; empty = auto ("Rectangle 12"). Max 1024 bytes.' },
  [Prop.VISIBLE]: { id: Prop.VISIBLE, name: 'visible', type: ValueType.BOOL, default: true, kinds: NOT_PAGE, doc: 'Hidden layers are kept but not painted or hit.' },
  [Prop.LOCKED]: { id: Prop.LOCKED, name: 'locked', type: ValueType.BOOL, default: false, kinds: NOT_PAGE, doc: 'Locked layers cannot be selected on canvas.' },
  [Prop.X]: { id: Prop.X, name: 'x', type: ValueType.F32, default: 0, kinds: NOT_PAGE, doc: 'Left of the unrotated box, parent space.' },
  [Prop.Y]: { id: Prop.Y, name: 'y', type: ValueType.F32, default: 0, kinds: NOT_PAGE, doc: 'Top of the unrotated box, parent space.' },
  [Prop.W]: { id: Prop.W, name: 'width', type: ValueType.F32, default: 0, kinds: NOT_PAGE, min: 0, doc: 'Width (lines: length).' },
  [Prop.H]: { id: Prop.H, name: 'height', type: ValueType.F32, default: 0, kinds: NOT_PAGE, min: 0, doc: 'Height (lines: 0).' },
  [Prop.ROTATION]: { id: Prop.ROTATION, name: 'rotation', type: ValueType.F32, default: 0, kinds: NOT_PAGE, doc: 'Radians, clockwise (y down), about the box center.' },
  [Prop.OPACITY]: { id: Prop.OPACITY, name: 'opacity', type: ValueType.F32, default: 1, kinds: NOT_PAGE, min: 0, max: 1, doc: 'Layer opacity 0..1, stored at 1/255 precision (rules round to nearest).' },
  [Prop.FILL]: { id: Prop.FILL, name: 'fill', type: ValueType.U32, default: 0, kinds: BOXED | kindMask(K.TEXT, K.PAGE), doc: 'RGBA8 fill (text: text color; page: canvas background).' },
  [Prop.STROKE]: { id: Prop.STROKE, name: 'stroke', type: ValueType.U32, default: 0, kinds: STROKED, doc: 'RGBA8 stroke color.' },
  [Prop.STROKE_WIDTH]: { id: Prop.STROKE_WIDTH, name: 'strokeWidth', type: ValueType.F32, default: 0, kinds: STROKED, min: 0, doc: 'Inside for closed shapes, centered for lines/paths.' },
  [Prop.CORNER_RADIUS]: { id: Prop.CORNER_RADIUS, name: 'cornerRadius', type: ValueType.F32, default: 0, kinds: kindMask(K.RECT, K.FRAME), min: 0, doc: 'Uniform corner radius.' },
  [Prop.CLIP_CONTENT]: { id: Prop.CLIP_CONTENT, name: 'clipContent', type: ValueType.BOOL, default: false, kinds: kindMask(K.FRAME), doc: 'Clip children to the frame box.' },
  [Prop.POINTS]: { id: Prop.POINTS, name: 'points', type: ValueType.F32_ARRAY, default: null, kinds: kindMask(K.PATH), doc: 'Polyline x0,y0,x1,y1,... relative to the node box top-left. Max 65536 points.' },
  [Prop.TEXT]: { id: Prop.TEXT, name: 'text', type: ValueType.STRING, default: '', kinds: kindMask(K.TEXT), doc: 'Text content (whole-string last-writer-wins). Max 64 KiB.' },
  [Prop.FONT_SIZE]: { id: Prop.FONT_SIZE, name: 'fontSize', type: ValueType.F32, default: 16, kinds: kindMask(K.TEXT), min: 1, max: 4096, doc: 'Font size, px.' },
  [Prop.FONT_WEIGHT]: { id: Prop.FONT_WEIGHT, name: 'fontWeight', type: ValueType.I32, default: 400, kinds: kindMask(K.TEXT), min: 100, max: 900, doc: '400 or 700 until more weights ship.' },
  [Prop.TEXT_ALIGN]: { id: Prop.TEXT_ALIGN, name: 'textAlign', type: ValueType.I32, default: TextAlign.LEFT, kinds: kindMask(K.TEXT), min: 0, max: 2, doc: 'TextAlign.' },
  [Prop.LINE_HEIGHT]: { id: Prop.LINE_HEIGHT, name: 'lineHeight', type: ValueType.F32, default: 0, kinds: kindMask(K.TEXT), min: 0, doc: 'px; 0 = auto (1.4 x font size).' },
  [Prop.TEXT_SIZING]: { id: Prop.TEXT_SIZING, name: 'textSizing', type: ValueType.I32, default: TextSizing.AUTO_WIDTH, kinds: kindMask(K.TEXT), min: 0, max: 2, doc: 'TextSizing.' },
};

const BY_NAME = new Map<string, PropInfo>(Object.values(PROP_INFO).map((p) => [p.name, p]));

export function propByName(name: string): PropInfo | undefined {
  return BY_NAME.get(name);
}

export function propInfo(id: PropId): PropInfo | undefined {
  return (PROP_INFO as Record<number, PropInfo>)[id];
}

export function isValidPropId(id: number): boolean {
  return Number.isInteger(id) && id >= 1 && id <= MAX_PROP_ID;
}
