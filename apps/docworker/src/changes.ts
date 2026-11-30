// Per-page change log for `changes?since=` (doc-workers.md): a bounded ring of (seq, client, created, changed,
// deleted ids) per cached page, filled from the doc's change feed after every applied batch (exact, including
// whole deleted subtrees). Ranges older than the ring are answered from the journal by journalChanges(),
// which sees op targets only: a DELETE lists its roots, not every descendant.

import { decodeBlock, type Doc } from '@linorahq/doc';
import { OpKind, formatNodeId, type Op } from '@linorahq/shared';

export interface BatchChanges {
  seq: number;
  client: number;
  created: Float64Array;
  changed: Float64Array;
  deleted: Float64Array;
}

export interface ChangesAnswer {
  created: string[];
  changed: string[];
  deleted: string[];
  authors: number[];
  truncated: boolean;
}

/** Ring bounds per page: whichever is hit first drops the oldest batches. */
export const RING_MAX_BATCHES = 4096;
export const RING_MAX_IDS = 64 * 1024;

export class ChangeRing {
  private readonly batches: BatchChanges[] = [];
  private head = 0;
  private ids = 0;
  /** Highest seq whose changes are known only partially/not at all (ring covers (floor, last]). */
  floor: number;

  constructor(floorSeq: number) {
    this.floor = floorSeq;
  }

  get size(): number {
    return this.batches.length - this.head;
  }

  get bytes(): number {
    return this.ids * 8 + this.size * 64;
  }

  /** Records the doc's drained change set for the batch just applied at doc.seq. */
  record(doc: Doc, client: number): void {
    const cs = doc.drainChanges();
    const created = new Float64Array(cs.created.length);
    for (let i = 0; i < created.length; i++) created[i] = doc.idOf(cs.created[i]);
    // TRANSFORM roots come in cs.transforms (ADR 0103), not in cs.changed: count them as changed too
    let nt = 0;
    for (const t of cs.transforms) nt += t.roots.length;
    let changed = new Float64Array(cs.changed.length + nt);
    for (let i = 0; i < cs.changed.length; i++) changed[i] = doc.idOf(cs.changed[i]);
    if (nt) {
      let k = cs.changed.length;
      const seen = new Set<number>();
      for (let i = 0; i < k; i++) seen.add(changed[i]);
      for (const t of cs.transforms) {
        for (let i = 0; i < t.roots.length; i++) {
          const id = doc.idOf(t.roots[i]);
          if (!seen.has(id)) {
            seen.add(id);
            changed[k++] = id;
          }
        }
      }
      if (k < changed.length) changed = changed.slice(0, k);
    }
    const deleted = Float64Array.from(cs.deletedIds);
    this.push({ seq: doc.seq, client, created, changed, deleted });
  }

  push(b: BatchChanges): void {
    this.batches.push(b);
    this.ids += b.created.length + b.changed.length + b.deleted.length;
    while (this.size > RING_MAX_BATCHES || (this.ids > RING_MAX_IDS && this.size > 1)) {
      const old = this.batches[this.head];
      this.ids -= old.created.length + old.changed.length + old.deleted.length;
      this.floor = old.seq;
      this.head++;
    }
    if (this.head > 1024 && this.head * 2 > this.batches.length) {
      this.batches.splice(0, this.head);
      this.head = 0;
    }
  }

  /** True when the ring holds every batch after `since`. */
  covers(since: number): boolean {
    return since >= this.floor;
  }

  /** Changes after `since` (requires covers(since)). */
  answer(since: number, limit: number): ChangesAnswer {
    const acc = new Accumulator();
    this.addTo(acc, since);
    return acc.result(limit);
  }

  /** Feeds every ring batch after `since` into `acc` (in seq order). */
  addTo(acc: Accumulator, since: number): void {
    for (let i = this.head; i < this.batches.length; i++) {
      const b = this.batches[i];
      if (b.seq > since) acc.batch(b.client, b.created, b.changed, b.deleted);
    }
  }
}

const S_CREATED = 1;
const S_CHANGED = 2;
const S_DELETED = 3;

/**
 * Net status per id over a range: created (then changed) = created; deleted wins over everything; changed only
 * for ids that existed before the range.
 */
export class Accumulator {
  private readonly status = new Map<number, number>();
  private readonly authors = new Set<number>();

  batch(client: number, created: ArrayLike<number>, changed: ArrayLike<number>, deleted: ArrayLike<number>): void {
    this.authors.add(client);
    const st = this.status;
    for (let i = 0; i < deleted.length; i++) st.set(deleted[i], S_DELETED);
    for (let i = 0; i < created.length; i++) st.set(created[i], S_CREATED); // RESTORE after DELETE: back to created
    for (let i = 0; i < changed.length; i++) {
      const id = changed[i];
      const s = st.get(id);
      if (s === undefined) st.set(id, S_CHANGED);
    }
  }

  result(limit: number): ChangesAnswer {
    const created: string[] = [];
    const changed: string[] = [];
    const deleted: string[] = [];
    let truncated = false;
    const ids = [...this.status.keys()].sort((a, b) => a - b);
    for (const id of ids) {
      const s = this.status.get(id)!;
      const list = s === S_CREATED ? created : s === S_CHANGED ? changed : deleted;
      if (list.length >= limit) truncated = true;
      else list.push(formatNodeId(id));
    }
    return { created, changed, deleted, authors: [...this.authors].sort((a, b) => a - b), truncated };
  }
}

/** Touched ids of one journal batch from its ops (CREATE/CREATE_BULK/RESTORE created, SET changed, DELETE roots deleted). */
export function opsChanges(ops: readonly Op[]): { created: number[]; changed: number[]; deleted: number[] } {
  const created: number[] = [];
  const changed: number[] = [];
  const deleted: number[] = [];
  for (const op of ops) {
    switch (op.k) {
      case OpKind.CREATE:
        created.push(op.id);
        break;
      case OpKind.SET:
        changed.push(op.id);
        break;
      case OpKind.DELETE:
        for (const id of op.ids) deleted.push(id);
        break;
      // bulk ops (ADR 0103): every listed node changed (geometry). TRANSFORM moves whole subtrees, but only the
      // listed roots' own props change; descendants keep their parent-relative values.
      case OpKind.TRANSFORM:
      case OpKind.SET_GEOMETRY:
        for (let i = 0; i < op.ids.length; i++) changed.push(op.ids[i]);
        break;
      case OpKind.CREATE_BULK:
      case OpKind.RESTORE: {
        try {
          for (const n of decodeBlock(op.block).nodes) created.push(n.id);
        } catch {
          // malformed blocks were rejected upstream; nothing to report
        }
        break;
      }
    }
  }
  return { created, changed, deleted };
}
