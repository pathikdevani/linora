// Stateless op checks over Op objects (DocCore local and sequenced apply). This is the object-form
// twin of scan.ts (which checks the same rules over wire bytes); both read rules.ts and share
// codec/block.ts for block payloads. The order of checks is the canonical one listed in rules.ts.
// Values that the wire codec could not encode (wrong JS type, non-integer I32, ids that are not
// safe integers) are rejected here as BAD_VALUE; they can never reach the server.

import { GEOMETRY_FIELDS, MAX_COORD, OpKind, Prop, ROOT_ID, Reject, ValueType, clientOf, isNodeId, type Op, type PropValue } from '@linorahq/shared';
import { utf8Length } from './bytes.ts';
import { validateBlock } from './codec/block.ts';
import { isValidKey } from './keys.ts';
import {
  ALL_KINDS_MASK,
  PROP_MASK,
  PROP_MAX_BYTES,
  PROP_TYPE,
  isCreatable,
  isValidPropId,
  numberOk,
  pointCountOk,
  pointOk,
  propAllowed,
} from './rules.ts';

/** Results of the last statelessVerdict call that the structural phase needs. */
export const lastScan = {
  /** AND of the kind masks of the known props written (SET). */
  allowedKinds: ALL_KINDS_MASK,
  /** SET: the PARENT_INDEX value's parent, or -1. */
  newParent: -1,
  newKey: '',
};

/** Validates one prop value as the wire checks would. 0 or a RejectReason. */
export function checkPropValue(pv: PropValue): number {
  const p = pv.p;
  if (typeof p !== 'number' || !Number.isInteger(p) || !isValidPropId(p)) return Reject.BAD_VALUE;
  const known = PROP_TYPE[p];
  const t = pv.t ?? known;
  if (!t) return Reject.BAD_VALUE; // unknown prop without a type cannot be encoded
  if (known && t !== known) return Reject.BAD_VALUE;
  const v = pv.v;
  switch (t) {
    case ValueType.F32:
      if (typeof v !== 'number') return Reject.BAD_VALUE;
      return !known || numberOk(p, Math.fround(v)) ? 0 : Reject.BAD_VALUE;
    case ValueType.F64:
      return typeof v === 'number' ? 0 : Reject.BAD_VALUE;
    case ValueType.U32:
      return typeof v === 'number' ? 0 : Reject.BAD_VALUE;
    case ValueType.I32:
      if (typeof v !== 'number' || !Number.isInteger(v) || v < -0x80000000 || v > 0x7fffffff) return Reject.BAD_VALUE;
      return !known || numberOk(p, v) ? 0 : Reject.BAD_VALUE;
    case ValueType.BOOL:
      return typeof v === 'boolean' ? 0 : Reject.BAD_VALUE;
    case ValueType.STRING:
      // a leading U+FEFF would be stripped by the wire decoder (see bytes.ts startsWithBom)
      if (typeof v !== 'string' || v.charCodeAt(0) === 0xfeff) return Reject.BAD_VALUE;
      return !known || utf8Length(v) <= PROP_MAX_BYTES[p] ? 0 : Reject.BAD_VALUE;
    case ValueType.BYTES:
      return v instanceof Uint8Array ? 0 : Reject.BAD_VALUE;
    case ValueType.NODE_REF:
      return isNodeId(v) ? 0 : Reject.BAD_VALUE;
    case ValueType.F32_ARRAY: {
      if (!(v instanceof Float32Array)) return Reject.BAD_VALUE;
      if (!known) return 0;
      if (!pointCountOk(v.length)) return Reject.BAD_VALUE;
      for (let i = 0; i < v.length; i++) if (!pointOk(v[i])) return Reject.BAD_VALUE;
      return 0;
    }
    case ValueType.PARENT_INDEX: {
      if (typeof v !== 'object' || v === null || v instanceof Uint8Array || v instanceof Float32Array) return Reject.BAD_VALUE;
      return isNodeId(v.parent) && typeof v.key === 'string' && (known !== 0 || v.key.charCodeAt(0) !== 0xfeff) ? 0 : Reject.BAD_VALUE;
    }
    default:
      return Reject.BAD_VALUE;
  }
}

/**
 * Stateless verdict of one op for author `client` (0 = valid). `ownership` = check CREATE/CREATE_BULK
 * id ownership (local apply; sequenced apply skips it, ADR 0101). Sets `lastScan`.
 */
export function statelessVerdict(op: Op, client: number, ownership: boolean): number {
  lastScan.allowedKinds = ALL_KINDS_MASK;
  lastScan.newParent = -1;
  switch (op.k) {
    case OpKind.CREATE: {
      if (!isNodeId(op.id) || !isNodeId(op.parent) || typeof op.key !== 'string' || !Array.isArray(op.props)) return Reject.BAD_VALUE;
      if (!isCreatable(op.kind)) return Reject.BAD_KIND;
      if (ownership && clientOf(op.id) !== client) return Reject.FOREIGN_ID;
      if (!isValidKey(op.key)) return Reject.BAD_KEY;
      let allowed = true;
      for (const pv of op.props) {
        const r = checkPropValue(pv);
        if (r !== 0) return r;
        if (pv.p === Prop.PARENT_INDEX) return Reject.BAD_VALUE;
        if (PROP_TYPE[pv.p] && !propAllowed(pv.p, op.kind)) allowed = false;
      }
      return allowed ? 0 : Reject.NOT_ALLOWED;
    }
    case OpKind.SET: {
      if (!isNodeId(op.id) || !Array.isArray(op.props)) return Reject.BAD_VALUE;
      let mask = ALL_KINDS_MASK;
      let seenPi = false;
      for (const pv of op.props) {
        const r = checkPropValue(pv);
        if (r !== 0) return r;
        if (pv.p === Prop.PARENT_INDEX) {
          if (op.id === ROOT_ID) return Reject.ROOT_IMMUTABLE;
          if (seenPi) return Reject.BAD_VALUE;
          seenPi = true;
          const pi = pv.v as { parent: number; key: string };
          if (!isValidKey(pi.key)) return Reject.BAD_KEY;
          lastScan.newParent = pi.parent;
          lastScan.newKey = pi.key;
        }
        if (PROP_TYPE[pv.p]) mask &= PROP_MASK[pv.p];
      }
      lastScan.allowedKinds = mask;
      return 0;
    }
    case OpKind.DELETE: {
      if (!Array.isArray(op.ids)) return Reject.BAD_VALUE;
      for (const id of op.ids) if (!isNodeId(id)) return Reject.BAD_VALUE;
      for (const id of op.ids) if (id === ROOT_ID) return Reject.ROOT_IMMUTABLE;
      return 0;
    }
    case OpKind.CREATE_BULK:
    case OpKind.RESTORE: {
      if (!(op.block instanceof Uint8Array)) return Reject.BAD_VALUE;
      return validateBlock(op.block, 0, op.block.length, client, ownership && op.k === OpKind.CREATE_BULK);
    }
    case OpKind.TRANSFORM: {
      const r = idArrayVerdict(op.ids);
      if (r !== 0) return r;
      return deltaOk(op.dx) && deltaOk(op.dy) ? 0 : Reject.BAD_VALUE;
    }
    case OpKind.SET_GEOMETRY: {
      const r = idArrayVerdict(op.ids);
      if (r !== 0) return r;
      const n = op.ids.length;
      let cols = 0;
      for (let b = 0; b < GEOMETRY_FIELDS.length; b++) {
        const a = op[GEOMETRY_FIELDS[b]];
        if (a === undefined) continue;
        if (!(a instanceof Float32Array) || a.length !== n) return Reject.BAD_VALUE;
        cols++;
        const p = GEOMETRY_PROPS[b];
        for (let i = 0; i < n; i++) if (!numberOk(p, a[i])) return Reject.BAD_VALUE;
      }
      return cols === 0 ? Reject.BAD_VALUE : 0;
    }
    default:
      return Reject.BAD_VALUE;
  }
}

/** Prop id per GeometryCol bit (SetGeometryOp columns follow the rules of these props). */
export const GEOMETRY_PROPS: readonly number[] = [Prop.X, Prop.Y, Prop.W, Prop.H, Prop.ROTATION];

/** Largest |dx| / |dy| of a TRANSFORM (any in-range coordinate can reach any other). */
export const MAX_TRANSLATE = 2 * MAX_COORD;

export function deltaOk(d: number): boolean {
  return typeof d === 'number' && d >= -MAX_TRANSLATE && d <= MAX_TRANSLATE; // false for NaN
}

/**
 * TRANSFORM / SET_GEOMETRY ids: a Float64Array of strictly ascending safe ids (what the wire can
 * carry, else BAD_VALUE), without ROOT (ROOT_IMMUTABLE). Same order as scan.ts.
 */
function idArrayVerdict(ids: unknown): number {
  if (!(ids instanceof Float64Array)) return Reject.BAD_VALUE;
  let prev = -1;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!(id > prev) || !Number.isSafeInteger(id)) return Reject.BAD_VALUE;
    prev = id;
  }
  return ids.length > 0 && ids[0] === ROOT_ID ? Reject.ROOT_IMMUTABLE : 0;
}
