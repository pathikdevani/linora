// Row and text formatting for query responses (NodeTableRes rows, outline lines). Values are in the JSON-op
// form of @linorahq/doc/json (PROP_INFO names and types: colors "#RRGGBB[AA]", enums as ints, points flat), so
// clients (MCP undo/duplicate) can feed them straight back into propsFromJson. Floats stored as f32 come
// back as the shortest decimal that round-trips to the same f32; computed values (bounds) are rounded to
// 1/1000 px. Fields that do not apply to a node's kind are null.

import type { Doc } from '@linorahq/doc';
import {
  DEFAULT_FIELDS,
  NODE_FIELDS,
  NODE_KIND_NAME,
  PROP_INFO,
  Prop,
  colorToHex,
  formatNodeId,
  isContainerKind,
  type KnownPropId,
  type NodeField,
  type NodeKind,
  type NodeKindName,
  type OutlineEntry,
  type Rect,
} from '@linorahq/shared';

const KIND_MASK = 31;

/** Shortest decimal that is the same f32 (0.1 instead of 0.10000000149011612). */
export function f32(v: number): number {
  if (Number.isInteger(v) || !Number.isFinite(v)) return v;
  for (let p = 1; p <= 9; p++) {
    const s = Number(v.toPrecision(p));
    if (Math.fround(s) === v) return s;
  }
  return v;
}

/** Computed (f64) geometry rounded to 1/1000. */
export function r3(v: number): number {
  const r = Math.round(v * 1000) / 1000;
  return r === 0 ? 0 : r;
}

export function rectArray(b: Rect): [number, number, number, number] {
  return [r3(b.x), r3(b.y), r3(b.w), r3(b.h)];
}

/** Requested fields -> column list: default set, 'all' = every NODE_FIELD, duplicates removed, order kept. */
export function resolveFields(req: readonly string[] | undefined): NodeField[] {
  if (!req || req.length === 0) return [...DEFAULT_FIELDS];
  if (req.includes('all')) return [...NODE_FIELDS];
  const out: NodeField[] = [];
  for (const f of req) if (!out.includes(f as NodeField) && (NODE_FIELDS as readonly string[]).includes(f)) out.push(f as NodeField);
  return out.length ? out : [...DEFAULT_FIELDS];
}

const FIELD_PROP: Partial<Record<NodeField, KnownPropId>> = {
  name: Prop.NAME,
  x: Prop.X,
  y: Prop.Y,
  width: Prop.W,
  height: Prop.H,
  rotation: Prop.ROTATION,
  fill: Prop.FILL,
  stroke: Prop.STROKE,
  strokeWidth: Prop.STROKE_WIDTH,
  cornerRadius: Prop.CORNER_RADIUS,
  opacity: Prop.OPACITY,
  visible: Prop.VISIBLE,
  locked: Prop.LOCKED,
  clipContent: Prop.CLIP_CONTENT,
  text: Prop.TEXT,
  fontSize: Prop.FONT_SIZE,
  fontWeight: Prop.FONT_WEIGHT,
  textAlign: Prop.TEXT_ALIGN,
  lineHeight: Prop.LINE_HEIGHT,
  textSizing: Prop.TEXT_SIZING,
  points: Prop.POINTS,
};

/** One field's value for live handle h. */
export function fieldValue(doc: Doc, h: number, field: NodeField): unknown {
  const kind = (doc.cols.kindFlags[h] & KIND_MASK) as NodeKind;
  switch (field) {
    case 'id':
      return formatNodeId(doc.idOf(h));
    case 'type':
      return NODE_KIND_NAME[kind];
    case 'parent': {
      const p = doc.cols.parent[h];
      return p < 0 ? null : formatNodeId(doc.idOf(p));
    }
    case 'key':
      return doc.cols.parent[h] < 0 ? null : doc.keyAt(h);
    case 'bounds': {
      const b = doc.boundsAt(h, 'page');
      return b ? rectArray(b) : null;
    }
    case 'childCount':
      return isContainerKind(kind) ? doc.childCount(doc.idOf(h)) : 0;
  }
  const p = FIELD_PROP[field];
  if (p === undefined) return null;
  const info = PROP_INFO[p];
  if ((info.kinds & (1 << kind)) === 0) return null;
  const v = doc.getAt(h, p);
  if (v === undefined) return null;
  switch (p) {
    case Prop.FILL:
      return colorToHex(v as number);
    case Prop.STROKE:
      return (v as number) >>> 24 === 0 ? null : colorToHex(v as number);
    case Prop.POINTS: {
      const a = v as Float32Array;
      const out: number[] = new Array(a.length);
      for (let i = 0; i < a.length; i++) out[i] = f32(a[i]);
      return out;
    }
    case Prop.NAME:
    case Prop.TEXT:
    case Prop.VISIBLE:
    case Prop.LOCKED:
    case Prop.CLIP_CONTENT:
    case Prop.FONT_WEIGHT:
    case Prop.TEXT_ALIGN:
    case Prop.TEXT_SIZING:
      return v;
    default:
      return typeof v === 'number' ? f32(v) : v;
  }
}

/** Row of `fields` for live handle h. */
export function row(doc: Doc, h: number, fields: readonly NodeField[]): unknown[] {
  const out: unknown[] = new Array(fields.length);
  for (let i = 0; i < fields.length; i++) out[i] = fieldValue(doc, h, fields[i]);
  return out;
}

/** Row for an id that does not exist: the id, then nulls (`type === null` means missing). */
export function missingRow(idStr: string, fields: readonly NodeField[]): unknown[] {
  return fields.map((f) => (f === 'id' ? idStr : null));
}

// ---------------------------------------------------------------- outline text

export const OUTLINE_NAME_CHARS = 40;

function quoteName(name: string): string {
  const cut = name.length > OUTLINE_NAME_CHARS ? name.slice(0, OUTLINE_NAME_CHARS) + '…' : name;
  return JSON.stringify(cut);
}

export function hiddenText(hidden: Partial<Record<NodeKindName, number>> | undefined): string {
  if (!hidden) return '';
  const parts = (Object.entries(hidden) as [NodeKindName, number][]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  if (!parts.length) return '';
  let total = 0;
  for (const [, n] of parts) total += n;
  return `[+${total}: ${parts.map(([k, n]) => `${n} ${k}`).join(', ')}]`;
}

/** `<indent><id> <type> "<name>" x,y wxh` (+ ` [+N: 3 rect, 2 text]`), depth relative to the outline root. */
export function outlineLine(e: OutlineEntry, baseDepth = 0): string {
  const b = e.bounds;
  const hid = hiddenText(e.hidden);
  return `${'  '.repeat(Math.max(0, e.depth - baseDepth))}${formatNodeId(e.id)} ${NODE_KIND_NAME[e.kind]} ${quoteName(e.name)} ${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.w)}x${Math.round(b.h)}${hid ? ' ' + hid : ''}`;
}

/**
 * Outline text. On the first page (entries[0] is the outline root at depth 0), when the root has hidden
 * children its summary is repeated as the last line, indented one level, so a reader always sees how much of
 * the root it is missing (agreed with WP-F).
 */
export function outlineText(entries: readonly OutlineEntry[], firstPage: boolean): string {
  if (!entries.length) return '';
  const lines = entries.map((e) => outlineLine(e, 0));
  if (firstPage) {
    const rootHidden = hiddenText(entries[0].hidden);
    if (rootHidden && entries.length > 1) lines.push(`  ${rootHidden}`);
  }
  return lines.join('\n');
}
