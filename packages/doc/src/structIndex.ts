// StructIndex (ADR 0019, ADR 0101): the realtime room owner's structural view of a page.
// 14 B per slot: ids (Float64, sorted base; slot = position), parent slot (Int32), kind (Uint8),
// flags (Uint8). Slots created since load live after the base and are found through a small id ->
// slot hash ("delta"), merged into the sorted base when it exceeds max(64K, 10%) entries.
// A DELETE flags only the deleted root; "exists" walks ancestors. Re-creating an id takes a fresh
// slot. Dead slots double as tombstones until a merge turns them into a compact sorted tombstone list
// (12 B each, retention per rules.ts) that RESTORE consults for ids owned by other clients.
//
// The checks run in the canonical order of rules.ts and mirror DocCore exactly (property-tested).

import {
  MAX_NODES_PER_PAGE,
  NodeKind,
  OpKind,
  Reject,
  clientOf,
  type BatchScan,
  type StructIndex,
  type StructIndexFactory,
} from '@linorahq/shared';
import { decodeStructure, retainTombstones, writeStructure } from './codec/structure.ts';
import { TOMBSTONE_RETAIN_SEQS, isContainer } from './rules.ts';
import { F64Map, IntMap } from './table.ts';

const DELETED = 1;

class Index implements StructIndex {
  /** Sorted ids of base slots [0, nBase). */
  private ids: Float64Array;
  private parent: Int32Array;
  private kind: Uint8Array;
  private flags: Uint8Array;
  private nBase: number;
  private nSlots: number;
  /** id -> newest slot for slots >= nBase. */
  private delta = new F64Map(64);
  /** Deleted-root slot -> seq at delete (mod 2^32; ages are computed wrap-safe). */
  private delStamp = new IntMap(16);
  private tombIds: Float64Array;
  /** Seq at delete (mod 2^32) per merged tombstone: 12 B per tombstone with tombIds. */
  private tombStamp: Uint32Array;
  /** Page seq as seen by the index (one per accepted batch). */
  seq: number;
  private liveUpper: number;
  private liveExact: boolean;
  /** Scratch for in-block duplicate detection. */
  private dupScratch = new Float64Array(64);

  constructor(seq: number, ids: Float64Array, parent: Int32Array, kind: Uint8Array, tombIds: Float64Array, tombAge: Uint32Array) {
    this.seq = seq;
    this.ids = ids;
    this.parent = parent;
    this.kind = kind;
    this.flags = new Uint8Array(ids.length);
    this.nBase = this.nSlots = ids.length;
    this.tombIds = tombIds;
    this.tombStamp = new Uint32Array(tombAge.length);
    for (let i = 0; i < tombAge.length; i++) this.tombStamp[i] = (seq - tombAge[i]) >>> 0;
    this.liveUpper = ids.length;
    this.liveExact = true;
  }

  get nodeCount(): number {
    if (!this.liveExact) this.recount();
    return this.liveUpper;
  }

  get bytes(): number {
    return (
      this.ids.byteLength +
      this.parent.byteLength +
      this.kind.byteLength +
      this.flags.byteLength +
      this.delta.bytes +
      this.delStamp.bytes +
      this.tombIds.byteLength +
      this.tombStamp.byteLength
    );
  }

  // ---------------------------------------------------------------- lookups

  private lookup(id: number): number {
    if (this.delta.size > 0) {
      const s = this.delta.get(id);
      if (s >= 0) return s;
    }
    const ids = this.ids;
    let lo = 0;
    let hi = this.nBase - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const v = ids[mid];
      if (v < id) lo = mid + 1;
      else if (v > id) hi = mid - 1;
      else return mid;
    }
    return -1;
  }

  private alive(s: number): boolean {
    const parent = this.parent;
    const flags = this.flags;
    for (; s >= 0; s = parent[s]) if (flags[s] & DELETED) return false;
    return true;
  }

  private liveSlot(id: number): number {
    const s = this.lookup(id);
    return s >= 0 && this.alive(s) ? s : -1;
  }

  /** Age (seq now - seq at delete) of a dead slot's deletion (nearest flagged ancestor-or-self). */
  private deadAge(s: number): number {
    for (; s >= 0; s = this.parent[s]) if (this.flags[s] & DELETED) return ((this.seq >>> 0) - (this.delStamp.get(s) >>> 0)) >>> 0;
    return 0;
  }

  /** RESTORE rule (ADR 0101): own ids always; another client's ids only while tombstoned and retained. */
  private restorable(id: number, client: number): boolean {
    if (clientOf(id) === client) return true;
    const s = this.lookup(id);
    // the newest slot of the id is dead here (NODE_EXISTS was checked first); dead slots are newer
    // than any merged tombstone of the same id
    if (s >= 0) return this.deadAge(s) <= TOMBSTONE_RETAIN_SEQS;
    const t = this.tombIds;
    let lo = 0;
    let hi = t.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (t[mid] < id) lo = mid + 1;
      else if (t[mid] > id) hi = mid - 1;
      else return (((this.seq >>> 0) - this.tombStamp[mid]) >>> 0) <= TOMBSTONE_RETAIN_SEQS;
    }
    return false;
  }

  private isAncestorOrSelf(anc: number, s: number): boolean {
    for (; s >= 0; s = this.parent[s]) if (s === anc) return true;
    return false;
  }

  private limitOk(n: number): boolean {
    if (this.liveUpper + n <= MAX_NODES_PER_PAGE) return true;
    this.recount();
    return this.liveUpper + n <= MAX_NODES_PER_PAGE;
  }

  /** Exact live count. Superseded slots of re-created ids are always dead (a re-create needs that). */
  private recount(): void {
    let live = 0;
    const state = new Uint8Array(this.nSlots); // 0 unknown, 1 alive, 2 dead
    for (let s = 0; s < this.nSlots; s++) if (this.resolve(s, state) === 1) live++;
    this.liveUpper = live;
    this.liveExact = true;
  }

  private resolve(s: number, state: Uint8Array): number {
    // walk up to a known state, then assign along the path
    let top = s;
    let r = 1;
    while (top >= 0) {
      if (state[top] !== 0) {
        r = state[top];
        break;
      }
      if (this.flags[top] & DELETED) {
        r = 2;
        break;
      }
      top = this.parent[top];
    }
    for (let c = s; c >= 0 && c !== top; c = this.parent[c]) state[c] = r;
    if (top >= 0 && state[top] === 0) state[top] = r;
    return r;
  }

  // ---------------------------------------------------------------- mutation

  private newSlot(id: number, parentSlot: number, kind: number): number {
    if (this.nSlots === this.parent.length) this.grow();
    const s = this.nSlots++;
    this.parent[s] = parentSlot;
    this.kind[s] = kind;
    this.flags[s] = 0;
    this.delta.set(id, s);
    this.liveUpper++;
    return s;
  }

  private grow(): void {
    const cap = Math.max(this.nSlots + 16, Math.ceil(this.parent.length * 1.25));
    const p = new Int32Array(cap);
    p.set(this.parent);
    this.parent = p;
    const k = new Uint8Array(cap);
    k.set(this.kind);
    this.kind = k;
    const f = new Uint8Array(cap);
    f.set(this.flags);
    this.flags = f;
  }

  private deleteSlot(s: number): void {
    this.flags[s] |= DELETED;
    this.delStamp.set(s, this.seq | 0);
    this.liveExact = false;
  }

  check(scan: BatchScan): void {
    if (this.run(scan, true)) this.seq++;
    this.maybeMerge();
  }

  replay(scan: BatchScan): void {
    this.run(scan, false);
    this.seq++;
    this.maybeMerge();
  }

  /** Runs structural checks on ops with verdict 0; returns true when any op was accepted. */
  private run(scan: BatchScan, write: boolean): boolean {
    let accepted = false;
    const n = scan.count;
    for (let i = 0; i < n; i++) {
      if (scan.verdict[i] !== 0) continue;
      const v = this.checkOne(scan, i);
      if (v !== 0) {
        if (write) scan.verdict[i] = v;
        continue;
      }
      this.applyOne(scan, i);
      accepted = true;
    }
    return accepted;
  }

  private checkOne(scan: BatchScan, i: number): number {
    switch (scan.opKind[i]) {
      case OpKind.CREATE: {
        if (this.liveSlot(scan.id[i]) >= 0) return Reject.NODE_EXISTS;
        const p = this.liveSlot(scan.parent[i]);
        if (p < 0) return Reject.PARENT_MISSING;
        if (!isContainer(this.kind[p])) return Reject.BAD_PARENT;
        if (!this.limitOk(1)) return Reject.BAD_VALUE;
        return 0;
      }
      case OpKind.SET: {
        const s = this.liveSlot(scan.id[i]);
        if (s < 0) return Reject.NODE_MISSING;
        if ((scan.allowedKinds[i] & (1 << this.kind[s])) === 0) return Reject.NOT_ALLOWED;
        if (scan.parent[i] >= 0) {
          const p = this.liveSlot(scan.parent[i]);
          if (p < 0) return Reject.PARENT_MISSING;
          if (!isContainer(this.kind[p])) return Reject.BAD_PARENT;
          if (this.isAncestorOrSelf(s, p)) return Reject.CYCLE;
        }
        return 0;
      }
      case OpKind.DELETE:
      case OpKind.TRANSFORM:
      case OpKind.SET_GEOMETRY: {
        // at least one listed node exists (missing ones are skipped); stops at the first live id
        const e0 = scan.extraStart[i];
        const e1 = e0 + scan.extraLen[i];
        for (let e = e0; e < e1; e++) if (this.liveSlot(scan.extraId[e]) >= 0) return 0;
        return Reject.NODE_MISSING;
      }
      case OpKind.CREATE_BULK:
      case OpKind.RESTORE: {
        const e0 = scan.extraStart[i];
        const n = scan.extraLen[i];
        const restore = scan.opKind[i] === OpKind.RESTORE;
        const ids = scan.extraId;
        if (this.liveSlot(ids[e0]) >= 0) return Reject.NODE_EXISTS;
        if (restore && !this.restorable(ids[e0], scan.client)) return Reject.FOREIGN_ID;
        const p = this.liveSlot(scan.extraParent[e0]);
        if (p < 0) return Reject.PARENT_MISSING;
        if (!isContainer(this.kind[p])) return Reject.BAD_PARENT;
        for (let e = e0 + 1; e < e0 + n; e++) {
          if (this.liveSlot(ids[e]) >= 0) return Reject.NODE_EXISTS;
          if (restore && !this.restorable(ids[e], scan.client)) return Reject.FOREIGN_ID;
        }
        if (this.hasDuplicates(ids, e0, n)) return Reject.NODE_EXISTS;
        if (!this.limitOk(n)) return Reject.BAD_VALUE;
        return 0;
      }
    }
    return Reject.BAD_VALUE;
  }

  private hasDuplicates(ids: Float64Array, e0: number, n: number): boolean {
    let increasing = true;
    for (let e = e0 + 1; e < e0 + n; e++) {
      if (ids[e] <= ids[e - 1]) {
        increasing = false;
        break;
      }
    }
    if (increasing) return false;
    if (this.dupScratch.length < n) this.dupScratch = new Float64Array(n);
    const s = this.dupScratch;
    s.set(ids.subarray(e0, e0 + n));
    const view = s.subarray(0, n).sort();
    for (let k = 1; k < n; k++) if (view[k] === view[k - 1]) return true;
    return false;
  }

  private applyOne(scan: BatchScan, i: number): void {
    switch (scan.opKind[i]) {
      case OpKind.CREATE:
        this.newSlot(scan.id[i], this.liveSlot(scan.parent[i]), scan.nodeKind[i]);
        return;
      case OpKind.SET:
        if (scan.parent[i] >= 0) this.parent[this.liveSlot(scan.id[i])] = this.liveSlot(scan.parent[i]);
        return;
      case OpKind.DELETE: {
        const e0 = scan.extraStart[i];
        const e1 = e0 + scan.extraLen[i];
        for (let e = e0; e < e1; e++) {
          const s = this.liveSlot(scan.extraId[e]);
          if (s >= 0) this.deleteSlot(s);
        }
        return;
      }
      case OpKind.CREATE_BULK:
      case OpKind.RESTORE: {
        const e0 = scan.extraStart[i];
        const e1 = e0 + scan.extraLen[i];
        for (let e = e0; e < e1; e++) {
          // parents precede children, so an in-block parent already has its new (live) slot
          this.newSlot(scan.extraId[e], this.liveSlot(scan.extraParent[e]), scan.extraKind[e]);
        }
        return;
      }
      // TRANSFORM / SET_GEOMETRY change geometry only: no structural effect
    }
  }

  // ---------------------------------------------------------------- merge

  private maybeMerge(): void {
    const d = this.nSlots - this.nBase;
    if (d > 65536 && d > this.nBase / 10) this.merge();
  }

  /** Folds delta slots into the sorted base; dead slots become tombstones (or are dropped). */
  merge(): void {
    const nS = this.nSlots;
    const state = new Uint8Array(nS);
    for (let s = 0; s < nS; s++) this.resolve(s, state);
    // current slot per id for delta entries; base slots shadowed by a delta entry are not current
    const shadowed = new Uint8Array(this.nBase);
    const deltaIds = new Float64Array(this.delta.size);
    const deltaSlots = new Int32Array(this.delta.size);
    let nd = 0;
    this.delta.forEach((id, s) => {
      deltaIds[nd] = id;
      deltaSlots[nd++] = s;
      const b = this.baseSlot(id);
      if (b >= 0) shadowed[b] = 1;
    });
    // live entries
    let nLive = 0;
    for (let s = 0; s < this.nBase; s++) if (state[s] === 1 && !shadowed[s]) nLive++;
    const liveDelta: number[] = [];
    for (let k = 0; k < nd; k++) if (state[deltaSlots[k]] === 1) liveDelta.push(k);
    liveDelta.sort((a, b) => deltaIds[a] - deltaIds[b]);
    nLive += liveDelta.length;
    const ids = new Float64Array(nLive);
    const kind = new Uint8Array(nLive);
    const oldOfNew = new Int32Array(nLive);
    const newOf = new Int32Array(nS).fill(-1);
    let a = 0;
    let b = 0;
    let o = 0;
    while (a < this.nBase || b < liveDelta.length) {
      while (a < this.nBase && (state[a] !== 1 || shadowed[a])) a++;
      const ida = a < this.nBase ? this.ids[a] : Infinity;
      const idb = b < liveDelta.length ? deltaIds[liveDelta[b]] : Infinity;
      if (ida === Infinity && idb === Infinity) break;
      let old: number;
      if (ida < idb) {
        old = a++;
        ids[o] = ida;
      } else {
        old = deltaSlots[liveDelta[b++]];
        ids[o] = idb;
      }
      newOf[old] = o;
      oldOfNew[o] = old;
      kind[o] = this.kind[old];
      o++;
    }
    const parent = new Int32Array(nLive);
    for (let k = 0; k < nLive; k++) {
      const op = this.parent[oldOfNew[k]];
      parent[k] = op < 0 ? -1 : newOf[op];
    }
    // tombstones: the newest slot's deletion age per id, then the previously merged list
    const tIds: number[] = [];
    const tAge: number[] = [];
    const seen = new Set<number>();
    const liveIds = new Set<number>();
    for (let k = 0; k < nd; k++) {
      const s = deltaSlots[k];
      if (state[s] === 1) liveIds.add(deltaIds[k]);
      else {
        tIds.push(deltaIds[k]);
        tAge.push(this.deadAge(s));
        seen.add(deltaIds[k]);
      }
    }
    for (let s = 0; s < this.nBase; s++) {
      if (shadowed[s]) continue;
      if (state[s] === 1) continue;
      tIds.push(this.ids[s]);
      tAge.push(this.deadAge(s));
      seen.add(this.ids[s]);
    }
    for (let k = 0; k < this.tombIds.length; k++) {
      const id = this.tombIds[k];
      if (seen.has(id) || liveIds.has(id)) continue;
      if (this.baseSlot(id) >= 0 && state[this.baseSlot(id)] === 1) continue;
      tIds.push(id);
      tAge.push(((this.seq >>> 0) - this.tombStamp[k]) >>> 0);
    }
    const kept = retainTombstones(tIds, tAge, tIds.length);
    this.ids = ids;
    this.parent = parent;
    this.kind = kind;
    this.flags = new Uint8Array(nLive);
    this.nBase = this.nSlots = nLive;
    this.delta.clear();
    this.delStamp.clear();
    this.tombIds = kept.ids;
    this.tombStamp = new Uint32Array(kept.ages.length);
    for (let k = 0; k < kept.ages.length; k++) this.tombStamp[k] = ((this.seq >>> 0) - kept.ages[k]) >>> 0;
    this.liveUpper = nLive;
    this.liveExact = true;
  }

  private baseSlot(id: number): number {
    let lo = 0;
    let hi = this.nBase - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const v = this.ids[mid];
      if (v < id) lo = mid + 1;
      else if (v > id) hi = mid - 1;
      else return mid;
    }
    return -1;
  }

  /** Structure section of the current state (tests, debugging; the compactor writes the real one). */
  encode(): Uint8Array {
    this.merge();
    const ages = new Uint32Array(this.tombStamp.length);
    for (let k = 0; k < ages.length; k++) ages[k] = ((this.seq >>> 0) - this.tombStamp[k]) >>> 0;
    return writeStructure(this.seq, this.ids, this.parent, this.kind, this.nBase, this.tombIds, ages, ages.length);
  }
}

export const structIndexFactory: StructIndexFactory & { fromStructure(bytes: Uint8Array): StructIndex & { seq: number; merge(): void; encode(): Uint8Array } } = {
  fromStructure(bytes: Uint8Array) {
    const s = decodeStructure(bytes);
    return new Index(s.seq, s.ids, s.parent, s.kind, s.tombIds, s.tombAge);
  },
  empty() {
    return new Index(0, new Float64Array([0]), new Int32Array([-1]), new Uint8Array([NodeKind.PAGE]), new Float64Array(0), new Uint32Array(0));
  },
};
