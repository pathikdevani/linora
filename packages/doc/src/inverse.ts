// Pure op helpers for peers that hold no DocCore (the MCP adapter builds CREATE_BULK blocks and its
// undo stacks from API reads). Same inverse shapes as DocCore.apply(..., { inverse: true }) (ADR 0008, ADR 0101):
// CREATE / CREATE_BULK / RESTORE -> DELETE of the created roots; SET -> SET of previous values;
// DELETE -> RESTORE of the removed subtrees (original ids, keys and props).

import { OpKind, type CreateBulkOp, type DeleteOp, type NodeId, type Op, type PropValue, type RestoreOp, type SetOp, type TransformOp } from '@linorahq/shared';
import { blockRoots, decodeBlock, encodeBlock, type BlockNode } from './codec/block.ts';

/** DELETE that undoes the given create ops (CREATE ids and the top-level nodes of bulk blocks). */
export function inverseOfCreates(ops: readonly Op[]): DeleteOp {
  const ids: NodeId[] = [];
  for (const op of ops) {
    if (op.k === OpKind.CREATE) ids.push(op.id);
    else if (op.k === OpKind.CREATE_BULK || op.k === OpKind.RESTORE) for (const id of blockRoots(op.block)) ids.push(id);
  }
  return { k: OpKind.DELETE, ids };
}

/** SET restoring `before` (the values read before the edit; include defaults for unset props). */
export function inverseOfSet(id: NodeId, before: readonly PropValue[]): SetOp {
  return { k: OpKind.SET, id, props: before.slice() };
}

/**
 * Undo of a TRANSFORM as the editors do it (ADR 0103): the opposite translation of the same ids
 * (relative, so concurrent moves by others are kept; exact unless a coordinate crossed a power of two).
 * DocCore's exact inverse (SET_GEOMETRY of the old x/y) is for reverting pending ops.
 */
export function inverseOfTransform(op: TransformOp): TransformOp {
  return { k: OpKind.TRANSFORM, ids: op.ids, dx: -op.dx || 0, dy: -op.dy || 0 };
}

/**
 * RESTORE re-creating a deleted subtree. `nodes` in pre-order (the root first, then descendants,
 * each after its parent), with every non-default prop; `rootParent` = the root's parent.
 */
export function restoreSubtree(rootParent: NodeId, nodes: readonly BlockNode[]): RestoreOp {
  return { k: OpKind.RESTORE, block: encodeBlock(rootParent, nodes) };
}

/** Inverse batch of a batch whose per-op inverses are given in op order: reversed and flattened. */
export function inverseBatch(perOp: readonly (readonly Op[])[]): Op[] {
  const out: Op[] = [];
  for (let i = perOp.length - 1; i >= 0; i--) for (const op of perOp[i]) out.push(op);
  return out;
}

/** CREATE_BULK of nodes in pre-order (several roots under `rootParent`; children after their parent). */
export function createBulk(rootParent: NodeId, nodes: readonly BlockNode[]): CreateBulkOp {
  return { k: OpKind.CREATE_BULK, block: encodeBlock(rootParent, nodes) };
}

export { encodeBlock, decodeBlock, blockRoots, type BlockNode };
