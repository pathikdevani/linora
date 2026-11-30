// Document operations. See docs/decisions/0019-authoritative-sequencer-structural-index.md.
//
// Seven op kinds cover every editor tool and command (see docs/architecture/editor.md for the map).
// Writes are absolute except TRANSFORM (a relative translate whose result depends only on IEEE f32
// arithmetic), so replicas that apply the same batches in server order converge byte for byte. A
// batch is validated op by op in order; the server rejects individual ops (never the whole batch
// unless its framing is malformed), reports them in the ACK, and journals/broadcasts only the
// accepted ones. Bulk ops: docs/decisions/0103-bulk-transform-and-geometry-ops.md.

import type { ClientSeq, NodeId, Seq } from './ids.ts';
import type { NodeKind } from './node-kinds.ts';
import type { PropId, ValueType } from './props.ts';

export const OpKind = {
  CREATE: 1,
  SET: 2,
  DELETE: 3,
  /** Many creates in one columnar block (bulk paste, generators, imports). Same semantics as CREATE. */
  CREATE_BULK: 4,
  /**
   * Undo of DELETE: re-creates deleted subtrees with their original ids (CREATE_BULK block format).
   * Ids of other clients must be restorable tombstones (docs/decisions/0101-restore-op-and-tombstones.md).
   */
  RESTORE: 5,
  /**
   * Moves many nodes by one parent-space delta: x += dx, y += dy for every listed node (ADR 0103).
   * Relative: concurrent moves of the same node compose in server order.
   */
  TRANSFORM: 6,
  /** Absolute geometry (x, y, w, h, rotation columns) for many nodes: undo of TRANSFORM, bulk resize. */
  SET_GEOMETRY: 7,
} as const;
export type OpKind = (typeof OpKind)[keyof typeof OpKind];

export interface ParentIndex {
  parent: NodeId;
  /** Fractional index key; see docs/architecture/document-core.md#fractional-keys. */
  key: string;
}

export type Value = number | boolean | string | Uint8Array | Float32Array | ParentIndex;

export interface PropValue {
  p: PropId;
  v: Value;
  /** Required only for prop ids unknown to this build (pass-through); otherwise taken from PROP_INFO. */
  t?: ValueType;
}

export interface CreateOp {
  k: typeof OpKind.CREATE;
  id: NodeId;
  kind: NodeKind;
  parent: NodeId;
  key: string;
  /** Initial props; absent props take their defaults. */
  props: PropValue[];
}

export interface SetOp {
  k: typeof OpKind.SET;
  id: NodeId;
  props: PropValue[];
}

/** Deletes each listed node with its whole subtree. Undo re-creates them with a RESTORE op (same ids). */
export interface DeleteOp {
  k: typeof OpKind.DELETE;
  ids: NodeId[];
}

/**
 * Columnar node block (format: docs/architecture/document-core.md#node-block-format, codec owned
 * by packages/doc). Nodes are in pre-order; parents precede children. Opaque to shared/.
 */
export interface CreateBulkOp {
  k: typeof OpKind.CREATE_BULK;
  block: Uint8Array;
}

/**
 * Re-creates deleted nodes with their original ids, keys and props (undo of DELETE). Same block format
 * and structural rules as CREATE_BULK, except that ids owned by another client are accepted while they
 * are restorable tombstones (deleted within the retention window and not re-created since).
 */
export interface RestoreOp {
  k: typeof OpKind.RESTORE;
  block: Uint8Array;
}

/**
 * Parent-space translation of many nodes (move/nudge of large selections; ADR 0103). For every listed
 * node that exists: x = fround(x + dx), y = fround(y + dy), clamped to +-MAX_COORD. Missing ids are
 * skipped (NODE_MISSING only when none exists). Listed nodes are typically the top-most selected
 * ones: their subtrees follow, being parent-relative. Equivalent to one SET {x, y} per listed node.
 */
export interface TransformOp {
  k: typeof OpKind.TRANSFORM;
  /** Strictly ascending, unique node ids. */
  ids: Float64Array;
  /** Parent-space delta, |d| <= 2 * MAX_COORD. */
  dx: number;
  dy: number;
}

/** SetGeometryOp column bits (wire byte `cols`): columns follow in this bit order. */
export const GeometryCol = { X: 1, Y: 2, W: 4, H: 8, ROTATION: 16 } as const;
/** Every GeometryCol bit. */
export const GEOMETRY_COLS_ALL = 31;

/**
 * Absolute geometry for many nodes: each present column holds one f32 value per listed id (same
 * order). Values follow the SET rules of x/y/w/h/rotation. Missing ids are skipped (NODE_MISSING only
 * when none exists). Equivalent to one SET of the present columns per listed node.
 */
export interface SetGeometryOp {
  k: typeof OpKind.SET_GEOMETRY;
  /** Strictly ascending, unique node ids. */
  ids: Float64Array;
  x?: Float32Array;
  y?: Float32Array;
  w?: Float32Array;
  h?: Float32Array;
  rotation?: Float32Array;
}

export type Op = CreateOp | SetOp | DeleteOp | CreateBulkOp | RestoreOp | TransformOp | SetGeometryOp;

/** Why the server (or a local doc) refused one op. */
export const Reject = {
  NODE_MISSING: 1,
  NODE_EXISTS: 2,
  PARENT_MISSING: 3,
  /** Reparent would make a node its own ancestor. */
  CYCLE: 4,
  /** Parent kind cannot have children, or kind not creatable. */
  BAD_PARENT: 5,
  BAD_KIND: 6,
  /** Wrong value type, NaN/Infinity, out of range, too long. */
  BAD_VALUE: 7,
  /** Known prop not applicable to this kind. */
  NOT_ALLOWED: 8,
  /** ROOT_ID cannot be deleted or reparented. */
  ROOT_IMMUTABLE: 9,
  BAD_KEY: 10,
  /**
   * Id belongs to another client's id space (clients may only create ids they own; RESTORE also
   * accepts another client's ids while they are restorable tombstones).
   */
  FOREIGN_ID: 11,
  /** Block failed to decode. */
  BAD_BLOCK: 12,
} as const;
export type RejectReason = (typeof Reject)[keyof typeof Reject];

export interface Rejection {
  /** Index of the op inside its batch. */
  index: number;
  reason: RejectReason;
}

/** What a client sends: ops it has already applied locally. */
export interface Batch {
  clientSeq: ClientSeq;
  ops: Op[];
}

/** What the server broadcasts to every other subscriber of the page. Rejected ops are removed. */
export interface SequencedBatch {
  seq: Seq;
  /** Author's clientId (0 = server). */
  client: number;
  ops: Op[];
}
