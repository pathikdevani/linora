// JSON op form (shared/src/api.ts JsonOp) <-> binary ops, for the API service and the MCP adapter.
// Prop names and value types come from PROP_INFO: colors "#RRGGBB[AA]" (or "none"), rotation in
// radians, points as a flat number array, parent as { parent: "c:n", key }. Conversion checks JSON
// shapes only; value ranges and structure are checked by the op pipeline (ScanBatch, StructIndex),
// so HTTP and WebSocket batches get identical verdicts.

import {
  GEOMETRY_FIELDS,
  NODE_KIND_NAME,
  OpKind,
  PROP_INFO,
  Reject,
  ValueType,
  colorToHex,
  formatNodeId,
  hexToColor,
  kindFromName,
  parseNodeId,
  propByName,
  type JsonOp,
  type KnownPropId,
  type NodeKind,
  type Op,
  type PropValue,
  type RejectReason,
  type SetGeometryOp,
  type Value,
} from '@linorahq/shared';
import { decodeBlock } from './codec/block.ts';

export class JsonOpError extends Error {
  readonly index: number;
  constructor(index: number, message: string) {
    super(message);
    this.index = index;
  }
}

type CreateType = Extract<JsonOp, { op: 'create' }>['type'];

function jsonValue(name: string, raw: unknown): PropValue {
  const info = propByName(name);
  if (!info) throw new Error(`unknown property "${name}"`);
  const p = info.id;
  switch (info.type) {
    case ValueType.F32:
      if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new Error(`${name} must be a finite number`);
      return { p, v: Math.fround(raw) };
    case ValueType.I32:
      if (typeof raw !== 'number' || !Number.isInteger(raw)) throw new Error(`${name} must be an integer`);
      return { p, v: raw };
    case ValueType.U32: {
      if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 0xffffffff) return { p, v: raw };
      const c = typeof raw === 'string' ? hexToColor(raw) : null;
      if (c === null) throw new Error(`${name} must be a color like "#RRGGBB", "#RRGGBBAA" or "none"`);
      return { p, v: c };
    }
    case ValueType.BOOL:
      if (typeof raw !== 'boolean') throw new Error(`${name} must be true or false`);
      return { p, v: raw };
    case ValueType.STRING:
      if (typeof raw !== 'string') throw new Error(`${name} must be a string`);
      return { p, v: raw };
    case ValueType.F32_ARRAY: {
      if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'number' || !Number.isFinite(x))) throw new Error(`${name} must be a flat array of numbers [x0, y0, x1, y1, ...]`);
      return { p, v: Float32Array.from(raw as number[]) };
    }
    case ValueType.PARENT_INDEX: {
      const o = raw as { parent?: unknown; key?: unknown } | null;
      const parent = typeof o?.parent === 'string' ? parseNodeId(o.parent) : null;
      if (parent === null || typeof o?.key !== 'string') throw new Error(`${name} must be { parent: "client:counter", key: string }`);
      return { p, v: { parent, key: o.key } };
    }
  }
  throw new Error(`property "${name}" cannot be set from JSON`);
}

/** JSON props object -> prop list (in object key order). Throws Error with a readable message. */
export function propsFromJson(obj: Record<string, unknown>): PropValue[] {
  const out: PropValue[] = [];
  for (const name of Object.keys(obj)) out.push(jsonValue(name, obj[name]));
  return out;
}

function valueToJson(p: number, v: Value): unknown {
  const info = (PROP_INFO as Record<number, (typeof PROP_INFO)[KnownPropId]>)[p];
  if (!info) return undefined;
  switch (info.type) {
    case ValueType.U32:
      return colorToHex(v as number);
    case ValueType.F32_ARRAY:
      return Array.from(v as Float32Array);
    case ValueType.PARENT_INDEX: {
      const pi = v as { parent: number; key: string };
      return { parent: formatNodeId(pi.parent), key: pi.key };
    }
    default:
      return v;
  }
}

/** Prop list -> JSON props object (props unknown to this build are omitted). */
export function propsToJson(props: readonly PropValue[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pv of props) {
    const info = (PROP_INFO as Record<number, (typeof PROP_INFO)[KnownPropId]>)[pv.p];
    if (info) out[info.name] = valueToJson(pv.p, pv.v);
  }
  return out;
}

function nodeId(s: unknown, what: string): number {
  const id = typeof s === 'string' ? parseNodeId(s) : null;
  if (id === null) throw new Error(`${what} must be a node id "client:counter"`);
  return id;
}

/** JSON ops -> binary ops. Throws JsonOpError (with the op index) on a shape error. */
export function jsonOpsToOps(json: readonly JsonOp[]): Op[] {
  const ops: Op[] = [];
  json.forEach((j, index) => {
    try {
      switch (j.op) {
        case 'create': {
          const kind = kindFromName(j.type);
          if (kind === undefined) throw new Error(`unknown type "${j.type}"`);
          ops.push({ k: OpKind.CREATE, id: nodeId(j.id, 'id'), kind, parent: nodeId(j.parent, 'parent'), key: j.key, props: propsFromJson(j.props ?? {}) });
          break;
        }
        case 'set':
          ops.push({ k: OpKind.SET, id: nodeId(j.id, 'id'), props: propsFromJson(j.props) });
          break;
        case 'delete':
          ops.push({ k: OpKind.DELETE, ids: j.ids.map((s) => nodeId(s, 'ids[]')) });
          break;
        case 'transform': {
          const ids = Float64Array.from(new Set(j.ids.map((s) => nodeId(s, 'ids[]')))).sort();
          if (typeof j.dx !== 'number' || typeof j.dy !== 'number') throw new Error('dx and dy must be numbers');
          ops.push({ k: OpKind.TRANSFORM, ids, dx: j.dx, dy: j.dy });
          break;
        }
        case 'setGeometry': {
          // ids ascending without duplicates (the first value of a repeated id wins), columns permuted alike
          const raw = j.ids.map((s) => nodeId(s, 'ids[]'));
          const order: number[] = [];
          const seen = new Set<number>();
          for (let i = 0; i < raw.length; i++) {
            if (seen.has(raw[i])) continue;
            seen.add(raw[i]);
            order.push(i);
          }
          order.sort((a, b) => raw[a] - raw[b]);
          const op: SetGeometryOp = { k: OpKind.SET_GEOMETRY, ids: Float64Array.from(order, (i) => raw[i]) };
          for (const f of GEOMETRY_FIELDS) {
            const col = j[f];
            if (col === undefined) continue;
            if (!Array.isArray(col) || col.length !== raw.length) throw new Error(`${f} needs one value per id (${raw.length})`);
            op[f] = Float32Array.from(order, (i) => col[i]);
          }
          if (GEOMETRY_FIELDS.every((f) => op[f] === undefined)) throw new Error('setGeometry needs at least one of x, y, w, h, rotation');
          ops.push(op);
          break;
        }
        default:
          throw new Error(`unknown op "${(j as { op: string }).op}"`);
      }
    } catch (e) {
      throw new JsonOpError(index, (e as Error).message);
    }
  });
  return ops;
}

/**
 * Binary ops -> JSON ops (change feeds, debugging). CREATE_BULK and RESTORE blocks expand into
 * 'create' entries in pre-order; unknown props are omitted.
 */
export function opsToJson(ops: readonly Op[]): JsonOp[] {
  const out: JsonOp[] = [];
  for (const op of ops) {
    switch (op.k) {
      case OpKind.CREATE:
        out.push({ op: 'create', id: formatNodeId(op.id), type: NODE_KIND_NAME[op.kind] as CreateType, parent: formatNodeId(op.parent), key: op.key, props: propsToJson(op.props) });
        break;
      case OpKind.SET:
        out.push({ op: 'set', id: formatNodeId(op.id), props: propsToJson(op.props) });
        break;
      case OpKind.DELETE:
        out.push({ op: 'delete', ids: op.ids.map(formatNodeId) });
        break;
      case OpKind.CREATE_BULK:
      case OpKind.RESTORE: {
        const { nodes } = decodeBlock(op.block);
        for (const n of nodes) {
          out.push({ op: 'create', id: formatNodeId(n.id), type: NODE_KIND_NAME[n.kind as NodeKind] as CreateType, parent: formatNodeId(n.parent), key: n.key, props: propsToJson(n.props) });
        }
        break;
      }
      case OpKind.TRANSFORM:
        out.push({ op: 'transform', ids: Array.from(op.ids, formatNodeId), dx: op.dx, dy: op.dy });
        break;
      case OpKind.SET_GEOMETRY: {
        const j: Extract<JsonOp, { op: 'setGeometry' }> = { op: 'setGeometry', ids: Array.from(op.ids, formatNodeId) };
        for (const f of GEOMETRY_FIELDS) {
          const col = op[f];
          if (col) j[f] = Array.from(col);
        }
        out.push(j);
        break;
      }
    }
  }
  return out;
}

const REASON_NAME: Record<number, string> = {};
for (const [name, value] of Object.entries(Reject)) REASON_NAME[value] = name;

/** "NOT_ALLOWED" etc. */
export function rejectReasonName(reason: RejectReason): string {
  return REASON_NAME[reason] ?? `REASON_${reason}`;
}

const HINTS: Record<number, string> = {
  [Reject.NODE_MISSING]: 'the node does not exist (deleted or never created); re-read the page',
  [Reject.NODE_EXISTS]: 'a node with this id already exists; allocate a fresh id',
  [Reject.PARENT_MISSING]: 'the parent does not exist; create it first or pick another parent',
  [Reject.CYCLE]: 'a node cannot be moved into itself or its own descendants',
  [Reject.BAD_PARENT]: 'only frames, groups and the page can contain children',
  [Reject.BAD_KIND]: 'unknown or non-creatable type',
  [Reject.BAD_VALUE]: 'a value has the wrong type, is not finite, is out of range or too long (or the page is full)',
  [Reject.NOT_ALLOWED]: 'a property does not apply to this node type',
  [Reject.ROOT_IMMUTABLE]: 'the page root cannot be deleted or moved',
  [Reject.BAD_KEY]: 'invalid order key; compute it with keyBetween from the neighbouring keys',
  [Reject.FOREIGN_ID]: 'ids must be "<yourClientId>:<n>" (allocate a clientId first)',
  [Reject.BAD_BLOCK]: 'the bulk node block is malformed',
};

/** One-line fix hint for a rejection (API responses, MCP tool results). */
export function rejectionHint(reason: RejectReason, op?: Op): string {
  let hint = HINTS[reason] ?? 'rejected';
  if (reason === Reject.NOT_ALLOWED && op && op.k === OpKind.SET) {
    const names = op.props.map((pv) => (PROP_INFO as Record<number, { name: string }>)[pv.p]?.name).filter(Boolean);
    if (names.length) hint = `one of ${names.join(', ')} does not apply to this node type`;
  }
  if (reason === Reject.NOT_ALLOWED && op && op.k === OpKind.CREATE) {
    const bad = op.props.filter((pv) => {
      const info = (PROP_INFO as Record<number, { kinds: number; name: string }>)[pv.p];
      return info && (info.kinds & (1 << op.kind)) === 0;
    });
    if (bad.length) hint = `${bad.map((pv) => (PROP_INFO as Record<number, { name: string }>)[pv.p].name).join(', ')} not valid on ${NODE_KIND_NAME[op.kind]}`;
  }
  return hint;
}

