// The one rule table (ADR 0019, document-core.md#rules). DocCore local validation (validate.ts, over
// Op objects), ScanBatch (scan.ts, zero-copy over bytes), the block codec and StructIndex all read
// these typed tables, so client and server agree by construction. A property test asserts it.
//
// Check order per op (the first failing check is the verdict; stateless checks always come before
// structural ones, because the server runs ScanBatch first and StructIndex only on survivors):
//   CREATE      stateless: BAD_KIND, FOREIGN_ID, BAD_KEY, props (BAD_VALUE; PARENT_INDEX not allowed
//               in CREATE props), NOT_ALLOWED (any known prop not applicable to the kind)
//               structural: NODE_EXISTS, PARENT_MISSING, BAD_PARENT, node limit (BAD_VALUE)
//   SET         stateless: props in order (BAD_VALUE; PARENT_INDEX: ROOT_IMMUTABLE on ROOT, BAD_KEY,
//               a second PARENT_INDEX in one op is BAD_VALUE)
//               structural: NODE_MISSING, NOT_ALLOWED, then for PARENT_INDEX: PARENT_MISSING,
//               BAD_PARENT, CYCLE
//   DELETE      stateless: ROOT_IMMUTABLE if ROOT is listed
//               structural: NODE_MISSING if none of the ids exists
//   CREATE_BULK stateless: block checks (codec/block.ts validateBlock)
//               structural: per node in order NODE_EXISTS (incl. duplicates inside the block), and
//               for the first node PARENT_MISSING, BAD_PARENT of the block's parent; then node limit
//   TRANSFORM   stateless: ids (BAD_VALUE above 2^53), ROOT_IMMUTABLE if ROOT is listed, BAD_VALUE if
//               dx or dy is not within +-2 * MAX_COORD (NaN included)
//               structural: NODE_MISSING if none of the ids exists (missing ones are skipped)
//   SET_GEOMETRY stateless: ids as TRANSFORM, BAD_VALUE without columns, then every value by the rules
//               of its prop (x, y, w, h, rotation: finite f32 within MAX_COORD, w/h >= 0)
//               structural: NODE_MISSING if none of the ids exists (missing ones are skipped); the
//               five props apply to every kind but PAGE, which only the (excluded) ROOT has
//
// Value rules: F32 values are checked after rounding to f32 (what the wire carries); every F32 prop
// must be finite with |v| <= MAX_COORD plus its PROP_INFO min/max; I32 within min/max; strings within
// their byte limits; points an even count <= 2 * MAX_PATH_POINTS of finite floats within MAX_COORD.
// Unknown prop ids (1..MAX_PROP_ID) are accepted as-is and preserved.

import {
  MAX_COORD,
  MAX_NAME_BYTES,
  MAX_PATH_POINTS,
  MAX_PROP_ID,
  MAX_TEXT_BYTES,
  NodeKind,
  PROP_INFO,
  Prop,
  ValueType,
  type KnownPropId,
} from '@linorahq/shared';

/** Value type per known prop id (0 = unknown to this build). */
export const PROP_TYPE = new Uint8Array(MAX_PROP_ID + 1);
/** PROP_INFO kind mask per known prop id. */
export const PROP_MASK = new Uint16Array(MAX_PROP_ID + 1);
/** Inclusive numeric bounds per known prop id (F32 and I32). */
export const PROP_MIN = new Float64Array(MAX_PROP_ID + 1);
export const PROP_MAX = new Float64Array(MAX_PROP_ID + 1);
/** Max UTF-8 bytes for STRING props. */
export const PROP_MAX_BYTES = new Uint32Array(MAX_PROP_ID + 1);

for (const info of Object.values(PROP_INFO)) {
  const id = info.id;
  PROP_TYPE[id] = info.type;
  PROP_MASK[id] = info.kinds;
  if (info.type === ValueType.F32) {
    PROP_MIN[id] = Math.max(info.min ?? -MAX_COORD, -MAX_COORD);
    PROP_MAX[id] = Math.min(info.max ?? MAX_COORD, MAX_COORD);
  } else if (info.type === ValueType.I32) {
    PROP_MIN[id] = info.min ?? -0x80000000;
    PROP_MAX[id] = info.max ?? 0x7fffffff;
  }
}
PROP_MAX_BYTES[Prop.NAME] = MAX_NAME_BYTES;
PROP_MAX_BYTES[Prop.TEXT] = MAX_TEXT_BYTES;

export const MAX_POINT_FLOATS = MAX_PATH_POINTS * 2;

/**
 * Most ids (DELETE / TRANSFORM / SET_GEOMETRY) plus block nodes (CREATE_BULK / RESTORE) one batch may
 * carry; ScanBatch fails framing above it (SR-03: bounds the scan arrays and the gateway -> owner
 * hand-off). Senders split bigger edits across batches (the sync client does it at commit).
 */
export const MAX_BATCH_EXTRAS = 1_048_576;
/** allowedKinds value when no known prop constrains the kind. */
export const ALL_KINDS_MASK = 0xffff;

/** Kinds that exist (bit = kind value). */
const VALID_KIND = new Uint8Array(32);
for (const k of Object.values(NodeKind)) VALID_KIND[k] = 1;

export function isValidKind(k: number): boolean {
  return k >= 0 && k < 32 && VALID_KIND[k] === 1;
}

/** Valid and creatable by ops (PAGE roots exist only as the page root). */
export function isCreatable(k: number): boolean {
  return isValidKind(k) && k !== NodeKind.PAGE;
}

export function isContainer(k: number): boolean {
  return k === NodeKind.PAGE || k === NodeKind.FRAME || k === NodeKind.GROUP;
}

export function isValidPropId(p: number): boolean {
  return p >= 1 && p <= MAX_PROP_ID;
}

export function isKnownProp(p: number): p is KnownPropId {
  return p >= 1 && p <= MAX_PROP_ID && PROP_TYPE[p] !== 0;
}

/** True when the known prop may be written on kind `k`. */
export function propAllowed(p: number, k: number): boolean {
  return (PROP_MASK[p] & (1 << k)) !== 0;
}

/** Bounds check of an F32 (already f32-rounded) or I32 value of a known prop. */
export function numberOk(p: number, v: number): boolean {
  return v >= PROP_MIN[p] && v <= PROP_MAX[p]; // false for NaN
}

export function pointCountOk(nFloats: number): boolean {
  return nFloats <= MAX_POINT_FLOATS && (nFloats & 1) === 0;
}

export function pointOk(v: number): boolean {
  return v >= -MAX_COORD && v <= MAX_COORD;
}

/** Opacity is stored at 1/255 precision: the canonical byte for a valid value in [0, 1]. */
export function opacityByte(v: number): number {
  return Math.round(v * 255);
}

/**
 * Tombstones (ADR 0101): a deleted id stays restorable by RESTORE (even when another client owns it)
 * for at least this many sequenced batches after its DELETE, and while the page holds no more than
 * MAX_TOMBSTONES_PER_PAGE newer tombstones. GC runs at StructIndex merge and at compaction.
 */
export const TOMBSTONE_RETAIN_SEQS = 1_000_000;
export const MAX_TOMBSTONES_PER_PAGE = 1_000_000;
