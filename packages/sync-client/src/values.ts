// Small op/value helpers shared by the session, the pending table and the undo stack.

import { OpKind, Prop, type NodeId, type Op, type PropValue, type SetGeometryOp, type TransformOp, type Value } from '@linorahq/shared';

/** Value equality as the doc stores it (typed arrays by content). */
export function valueEq(a: Value | undefined, b: Value | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (a instanceof Float32Array || a instanceof Uint8Array) {
    if (!(b instanceof a.constructor) || (b as typeof a).length !== a.length) return false;
    const bb = b as typeof a;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], bb[i])) return false;
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object' && !(b instanceof Float32Array) && !(b instanceof Uint8Array)) {
    return a.parent === b.parent && a.key === b.key;
  }
  return typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b);
}

/** Ops that change the tree shape: they need structural rebase when remote structure changes (sync.md). */
export function isStructural(op: Op): boolean {
  if (op.k === OpKind.DELETE || op.k === OpKind.RESTORE) return true;
  if (op.k === OpKind.SET) for (const pv of op.props) if (pv.p === Prop.PARENT_INDEX) return true;
  return false;
}

export function createsNodes(op: Op): boolean {
  return op.k === OpKind.CREATE || op.k === OpKind.CREATE_BULK || op.k === OpKind.RESTORE;
}

/** Ids an op names directly (SET/CREATE target, DELETE and bulk lists); blocks are opaque here. */
export function forEachOpId(op: Op, fn: (id: NodeId) => void): void {
  if (op.k === OpKind.SET || op.k === OpKind.CREATE) fn(op.id);
  else if (op.k === OpKind.DELETE) for (const id of op.ids) fn(id);
  else if (op.k === OpKind.TRANSFORM || op.k === OpKind.SET_GEOMETRY) for (let i = 0; i < op.ids.length; i++) fn(op.ids[i]);
}

/** TRANSFORM / SET_GEOMETRY (ADR 0103): geometry of many listed nodes, no per-node key entries. */
export function isBulkGeometry(op: Op): op is TransformOp | SetGeometryOp {
  return op.k === OpKind.TRANSFORM || op.k === OpKind.SET_GEOMETRY;
}

/** Index of `id` in a strictly ascending id list, or -1 (binary search). */
export function indexOfId(ids: Float64Array, id: NodeId): number {
  let lo = 0;
  let hi = ids.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = ids[mid];
    if (v === id) return mid;
    if (v < id) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

const GEOMETRY_PROP_COL: Record<number, 'x' | 'y' | 'w' | 'h' | 'rotation'> = { [Prop.X]: 'x', [Prop.Y]: 'y', [Prop.W]: 'w', [Prop.H]: 'h', [Prop.ROTATION]: 'rotation' };

/** The SetGeometryOp column a prop maps to (x, y, w, h, rotation), or undefined. */
export function geometryColumn(prop: number): 'x' | 'y' | 'w' | 'h' | 'rotation' | undefined {
  return GEOMETRY_PROP_COL[prop];
}

/** True when the bulk op writes `prop` (TRANSFORM: x/y; SET_GEOMETRY: its present columns). */
export function bulkWrites(op: TransformOp | SetGeometryOp, prop: number): boolean {
  const col = GEOMETRY_PROP_COL[prop];
  if (col === undefined) return false;
  return op.k === OpKind.TRANSFORM ? col === 'x' || col === 'y' : op[col] !== undefined;
}

/** Property writes of a SET op that the pending table tracks (PARENT_INDEX is structural). */
export function trackedProps(op: Op): readonly PropValue[] {
  return op.k === OpKind.SET ? op.props : EMPTY;
}

const EMPTY: readonly PropValue[] = [];
