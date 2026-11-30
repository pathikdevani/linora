// MCP property form <-> JSON-op form (shared/src/api.ts JsonOp, PROP_INFO names), with local validation so
// the agent gets every problem at once with its JSON path before anything is sent.
//
// MCP form (what agents write/read): rotation in degrees counter-clockwise; colors "#RRGGBB[AA]" | "none";
// points as [[x, y], ...]; textAlign/textSizing as names; lines may use x1,y1,x2,y2 (parent space).
// JSON-op form (API rows, @linorahq/doc/json): rotation radians clockwise; points flat; enums as ints.
// Text boxes are measured here with the shared metrics (ADR 0014): the author writes w/h in the same op.

import {
  MAX_COORD,
  MAX_NAME_BYTES,
  MAX_PATH_POINTS,
  MAX_TEXT_BYTES,
  NODE_KIND_NAME,
  NodeKind,
  PROP_INFO,
  TextSizing,
  hexToColor,
  isLineKind,
  propByName,
  type KnownPropId,
} from '@linorahq/shared';
import { createTextMeasurer } from '@linorahq/doc/text';
import { suggest } from './errors.ts';
import { degToRad, lineEndpoints, lineFromEndpoints, radToDeg } from './geometry.ts';

export type JsonProps = Record<string, unknown>;
/** A query row as an object (JSON-op form, null = not applicable). */
export type Row = Record<string, unknown>;

const measurer = createTextMeasurer();

export const ALIGN_NAMES = ['left', 'center', 'right'] as const;
export const SIZING_NAMES = ['auto-width', 'auto-height', 'fixed'] as const;

/** Writable MCP props (shared/src/mcp.ts nodeProps) besides `type`, `ref`, `children`. */
export const MCP_PROPS = [
  'name', 'x', 'y', 'width', 'height', 'rotation', 'x1', 'y1', 'x2', 'y2', 'fill', 'stroke', 'strokeWidth', 'cornerRadius',
  'opacity', 'visible', 'locked', 'clipContent', 'points', 'text', 'fontSize', 'fontWeight', 'textAlign', 'lineHeight', 'textSizing',
] as const;
const ENDPOINTS = ['x1', 'y1', 'x2', 'y2'] as const;
const TEXT_LAYOUT = ['text', 'fontSize', 'fontWeight', 'lineHeight', 'textSizing', 'width', 'height'];

/** Defaults for agent-created nodes, matching the editor's tools (fill #D9D9D9, lines/pencil stroke 2). */
export function creationDefaults(kind: NodeKind): JsonProps {
  switch (kind) {
    case NodeKind.RECT:
    case NodeKind.ELLIPSE:
    case NodeKind.POLYGON:
    case NodeKind.STAR:
      return { fill: '#D9D9D9' };
    case NodeKind.FRAME:
      return { fill: '#FFFFFF' };
    case NodeKind.TEXT:
      return { fill: '#000000' };
    case NodeKind.LINE:
    case NodeKind.ARROW:
    case NodeKind.PATH:
      return { stroke: '#000000', strokeWidth: 2 };
    default:
      return {};
  }
}

function utf8Len(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

function validProps(kind: NodeKind): string[] {
  const out: string[] = [];
  for (const name of MCP_PROPS) {
    if ((ENDPOINTS as readonly string[]).includes(name)) {
      if (isLineKind(kind)) out.push(name);
      continue;
    }
    const info = propByName(name);
    if (info && (info.kinds & (1 << kind)) !== 0) out.push(name);
  }
  return out;
}

/**
 * Converts MCP props of one node to JSON-op props. `current` (update) is the node's current row in JSON-op
 * form, used for partial line endpoints and text re-measuring. Problems are appended with `path`.
 */
export function toJsonProps(spec: Record<string, unknown>, kind: NodeKind, path: string, problems: string[], current?: Row): JsonProps {
  const out: JsonProps = {};
  const typeName = NODE_KIND_NAME[kind];
  const at = (k: string) => (path ? `${path}.${k}` : k);
  let bad = false;
  const fail = (k: string, msg: string) => {
    problems.push(`${at(k)}: ${msg}`);
    bad = true;
  };
  for (const [k, v] of Object.entries(spec)) {
    if (k === 'type' || k === 'ref' || k === 'children' || k === 'id' || v === undefined) continue;
    if ((ENDPOINTS as readonly string[]).includes(k)) {
      if (!isLineKind(kind)) fail(k, `only lines and arrows take ${k} (this is a ${typeName}); use x/y/width/height`);
      else if (typeof v !== 'number' || !Number.isFinite(v)) fail(k, 'must be a number');
      continue;
    }
    const info = propByName(k);
    if (!info || !(MCP_PROPS as readonly string[]).includes(k)) {
      fail(k, `unknown property${suggest(k, MCP_PROPS)}`);
      continue;
    }
    if ((info.kinds & (1 << kind)) === 0) {
      fail(k, `not valid on ${typeName}; valid: ${validProps(kind).join(', ')}`);
      continue;
    }
    switch (k) {
      case 'name':
        if (typeof v !== 'string') fail(k, 'must be a string');
        else if (utf8Len(v) > MAX_NAME_BYTES) fail(k, `too long (max ${MAX_NAME_BYTES} bytes)`);
        else out.name = v;
        break;
      case 'text':
        if (typeof v !== 'string') fail(k, 'must be a string');
        else if (utf8Len(v) > MAX_TEXT_BYTES) fail(k, `too long (max ${MAX_TEXT_BYTES / 1024} KiB); split into several text nodes`);
        else out.text = v;
        break;
      case 'fill':
      case 'stroke':
        if (typeof v !== 'string' || hexToColor(v) === null) fail(k, 'must be "#RRGGBB", "#RRGGBBAA" or "none"');
        else out[k] = v;
        break;
      case 'visible':
      case 'locked':
      case 'clipContent':
        if (typeof v !== 'boolean') fail(k, 'must be true or false');
        else out[k] = v;
        break;
      case 'rotation':
        if (typeof v !== 'number' || !Number.isFinite(v)) fail(k, 'must be a number of degrees');
        else out.rotation = degToRad(v);
        break;
      case 'textAlign': {
        const i = ALIGN_NAMES.indexOf(v as (typeof ALIGN_NAMES)[number]);
        if (i < 0) fail(k, `must be one of ${ALIGN_NAMES.join(', ')}`);
        else out.textAlign = i;
        break;
      }
      case 'textSizing': {
        const i = SIZING_NAMES.indexOf(v as (typeof SIZING_NAMES)[number]);
        if (i < 0) fail(k, `must be one of ${SIZING_NAMES.join(', ')}`);
        else out.textSizing = i;
        break;
      }
      case 'points': {
        if (!Array.isArray(v) || v.length < 2) {
          fail(k, 'needs at least 2 points [[x, y], ...]');
          break;
        }
        if (v.length > MAX_PATH_POINTS) {
          fail(k, `at most ${MAX_PATH_POINTS} points`);
          break;
        }
        const flat: number[] = [];
        let ok = true;
        for (const p of v) {
          if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= MAX_COORD)) ok = false;
          else flat.push(p[0], p[1]);
        }
        if (!ok) fail(k, 'each point must be [x, y] with finite numbers');
        else out.points = flat;
        break;
      }
      default: {
        // numeric props
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          fail(k, 'must be a number');
          break;
        }
        const pi = PROP_INFO[info.id as KnownPropId];
        if (pi.min !== undefined && v < pi.min) fail(k, `must be >= ${pi.min}`);
        else if (pi.max !== undefined && v > pi.max) fail(k, `must be <= ${pi.max}`);
        else if (Math.abs(v) > MAX_COORD) fail(k, `must be within +-${MAX_COORD}`);
        else if (k === 'fontWeight' && !Number.isInteger(v)) fail(k, 'must be an integer (400 or 700)');
        else out[k] = v;
      }
    }
  }
  if (bad) return out;

  // Lines: endpoints -> x/y/width/rotation (merging with the current endpoints on update).
  if (isLineKind(kind) && ENDPOINTS.some((e) => spec[e] !== undefined)) {
    let cur = { x1: 0, y1: 0, x2: 0, y2: 0 };
    if (current) cur = lineEndpoints(num(current.x), num(current.y), num(current.width), num(current.rotation));
    else if (!ENDPOINTS.every((e) => spec[e] !== undefined)) {
      problems.push(`${path || 'node'}: give all of x1, y1, x2, y2 (or x, y, width, rotation)`);
      return out;
    }
    const e = { x1: pick(spec.x1, cur.x1), y1: pick(spec.y1, cur.y1), x2: pick(spec.x2, cur.x2), y2: pick(spec.y2, cur.y2) };
    Object.assign(out, lineFromEndpoints(e.x1, e.y1, e.x2, e.y2));
  }
  if (isLineKind(kind) && out.height !== undefined && out.height !== 0) out.height = 0;

  // Paths: points define the box; normalize so the box starts at the top-left point.
  if (kind === NodeKind.PATH && Array.isArray(out.points)) {
    const pts = out.points as number[];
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
    if (minX !== 0 || minY !== 0) {
      for (let i = 0; i < pts.length; i += 2) {
        pts[i] -= minX;
        pts[i + 1] -= minY;
      }
      const baseX = out.x !== undefined ? (out.x as number) : current ? num(current.x) : 0;
      const baseY = out.y !== undefined ? (out.y as number) : current ? num(current.y) : 0;
      out.x = baseX + minX;
      out.y = baseY + minY;
    }
    if (out.width === undefined) out.width = maxX - minX;
    if (out.height === undefined) out.height = maxY - minY;
  }

  // Text: measure the box unless sizing is fixed.
  if (kind === NodeKind.TEXT && (!current || TEXT_LAYOUT.some((k) => spec[k] !== undefined))) measureText(out, spec, current);
  return out;
}

function num(v: unknown, d = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}
function pick(v: unknown, d: number): number {
  return typeof v === 'number' ? v : d;
}

/** Fills width/height (and textSizing on create) for a text node per its sizing mode. */
function measureText(out: JsonProps, spec: Record<string, unknown>, current?: Row) {
  const val = (k: string, d: unknown) => (out[k] !== undefined ? out[k] : current && current[k] !== null && current[k] !== undefined ? current[k] : d);
  let sizing: number;
  if (out.textSizing !== undefined) sizing = out.textSizing as number;
  else if (current) sizing = num(current.textSizing, TextSizing.AUTO_WIDTH);
  else {
    sizing = spec.width === undefined ? TextSizing.AUTO_WIDTH : spec.height === undefined ? TextSizing.AUTO_HEIGHT : TextSizing.FIXED;
    out.textSizing = sizing;
  }
  // An explicit width on an auto-width text switches it to wrapping, like dragging the side handle.
  if (sizing === TextSizing.AUTO_WIDTH && current && spec.width !== undefined && spec.textSizing === undefined) {
    sizing = TextSizing.AUTO_HEIGHT;
    out.textSizing = sizing;
  }
  if (sizing === TextSizing.FIXED) return;
  const text = String(val('text', ''));
  const fontSize = num(val('fontSize', 16), 16);
  const fontWeight = num(val('fontWeight', 400), 400);
  const lineHeight = num(val('lineHeight', 0), 0);
  if (sizing === TextSizing.AUTO_WIDTH) {
    const m = measurer.measure(text, fontSize, fontWeight, lineHeight, null);
    out.width = m.w;
    out.height = m.h;
  } else {
    const width = num(val('width', 0), 0);
    const m = measurer.measure(text, fontSize, fontWeight, lineHeight, width);
    out.width = width;
    out.height = m.h;
  }
}

// ---------------------------------------------------------------- display (rows -> MCP form)

/** Converts one JSON-op value to the MCP display form. */
export function toMcpValue(field: string, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  switch (field) {
    case 'rotation':
      return radToDeg(v as number);
    case 'textAlign':
      return ALIGN_NAMES[v as number] ?? v;
    case 'textSizing':
      return SIZING_NAMES[v as number] ?? v;
    case 'points': {
      const a = v as number[];
      const out: [number, number][] = [];
      for (let i = 0; i + 1 < a.length; i += 2) out.push([a[i], a[i + 1]]);
      return out;
    }
    default:
      return v;
  }
}

/** Props of a row that a block node needs to be re-created (everything non-null except identity/derived). */
const SKIP_IN_BLOCK = new Set(['id', 'type', 'parent', 'key', 'bounds', 'childCount']);
export function rowToJsonProps(row: Row): JsonProps {
  const out: JsonProps = {};
  for (const [k, v] of Object.entries(row)) {
    if (SKIP_IN_BLOCK.has(k) || v === null || v === undefined) continue;
    if (!propByName(k)) continue;
    out[k] = v;
  }
  return out;
}

