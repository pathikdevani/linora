// Undo/redo stacks of inverse op batches (ADR 0008): only this client's own transactions, limit 200.
// Shared by the editor (through DocSession) and the MCP peer.

import { OpKind, type NodeId, type Op } from '@linorahq/shared';

export const UNDO_LIMIT = 200;

export interface UndoEntry {
  label: string;
  /** Inverse ops, ready to commit as one batch. */
  ops: Op[];
}

export class UndoStack {
  private readonly undoList: UndoEntry[] = [];
  private readonly redoList: UndoEntry[] = [];
  readonly limit: number;

  constructor(limit = UNDO_LIMIT) {
    this.limit = limit;
  }

  get canUndo(): boolean {
    return this.undoList.length > 0;
  }

  get canRedo(): boolean {
    return this.redoList.length > 0;
  }

  get depth(): { undo: number; redo: number } {
    return { undo: this.undoList.length, redo: this.redoList.length };
  }

  /** A new transaction: clears redo. */
  push(entry: UndoEntry): void {
    if (entry.ops.length === 0) return;
    this.undoList.push(entry);
    if (this.undoList.length > this.limit) this.undoList.shift();
    this.redoList.length = 0;
  }

  popUndo(): UndoEntry | undefined {
    return this.undoList.pop();
  }

  popRedo(): UndoEntry | undefined {
    return this.redoList.pop();
  }

  /** After an undo: its inverse becomes redoable (keeps the redo stack). */
  pushRedo(entry: UndoEntry): void {
    if (entry.ops.length === 0) return;
    this.redoList.push(entry);
    if (this.redoList.length > this.limit) this.redoList.shift();
  }

  /** After a redo: its inverse becomes undoable again (keeps the redo stack). */
  pushUndoKeepRedo(entry: UndoEntry): void {
    if (entry.ops.length === 0) return;
    this.undoList.push(entry);
    if (this.undoList.length > this.limit) this.undoList.shift();
  }

  clear(): void {
    this.undoList.length = 0;
    this.redoList.length = 0;
  }
}

/**
 * Collapses the inverse of a gesture (inverses of every update, applied latest first) into the
 * smallest batch with the same effect: for every (node, prop) only the value from the earliest update
 * survives, and writes to nodes the inverse deletes later are dropped. Structural ops keep their order.
 */
export function compactInverse(applyOrder: readonly Op[]): Op[] {
  const seen = new Map<NodeId, Set<number>>();
  const deletedLater = new Set<NodeId>();
  const out: Op[] = [];
  for (let i = applyOrder.length - 1; i >= 0; i--) {
    const op = applyOrder[i];
    if (op.k === OpKind.DELETE) {
      for (const id of op.ids) deletedLater.add(id);
      out.push(op);
    } else if (op.k === OpKind.SET) {
      if (deletedLater.has(op.id)) continue;
      let s = seen.get(op.id);
      if (!s) {
        s = new Set();
        seen.set(op.id, s);
      }
      const props = [];
      for (const pv of op.props) {
        if (s.has(pv.p)) continue;
        s.add(pv.p);
        props.push(pv);
      }
      if (props.length) out.push(props.length === op.props.length ? op : { k: OpKind.SET, id: op.id, props });
    } else out.push(op);
  }
  out.reverse();
  // merge SETs of the same node that ended up adjacent
  const merged: Op[] = [];
  for (const op of out) {
    const prev = merged[merged.length - 1];
    if (op.k === OpKind.SET && prev && prev.k === OpKind.SET && prev.id === op.id) {
      merged[merged.length - 1] = { k: OpKind.SET, id: op.id, props: [...prev.props, ...op.props] };
    } else merged.push(op);
  }
  return merged;
}
