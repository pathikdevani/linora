// ReplicaSession: the DocSession implementation (sync.md). One page replica = DocCore + this client's
// unacked batches + undo stacks + presence, over a transport-neutral RoomLink (the realtime connection,
// the in-process LocalHub, or the offline loopback).
//
// Model: local = canonical + pending, where every replica applies server-accepted batches in seq
// order and per-(node, prop) last-writer-wins needs no transforms (ADR 0019).
// - Property writes: pending keys keep the canonical value underneath (shadow) and its seq. Remote
//   writes to a key with a live pending write update only the shadow. ACKs settle each key by seq.
// - Structure: when a remote batch changes the tree (DELETE, RESTORE, PARENT_INDEX) while ops are
//   pending, the session reverts its pending ops, applies the remote batch, and re-applies them with the
//   server's own rules. Ops that now fail are predicted rejections; predictions are re-evaluated on
//   every rebase (a later RESTORE can make them valid again) and settled by the ACK. Cost: O(pending
//   ops), only for remote structural batches.
// - ACK verdicts that differ from the prediction: extra rejections are rolled back; an op the server
//   accepted but the client predicted to fail means the replica is wrong, so the page is reloaded.
// Sync work runs on timers and socket events, never inside the render loop: the engine drains
// doc changes on its next frame.

import {
  MAX_INFLIGHT_BATCHES,
  MAX_MESSAGE_BYTES,
  MAX_OPS_PER_BATCH,
  OpKind,
  Prop,
  Reject,
  SELECTION_MAX_IDS,
  ByteWriter,
  canEdit,
  makeNodeId,
  propInfo,
  writeOp,
  type ClientSeq,
  type CommitOptions,
  type CommitResult,
  type DocCore,
  type DocSession,
  type FileId,
  type Gesture,
  type NodeId,
  type Op,
  type PageId,
  type ParentIndex,
  type PeerInfo,
  type PeerState,
  type PresenceUpdate,
  type PropId,
  type PropValue,
  type Rect,
  type Rejection,
  type RejectReason,
  type RemoteApplyInfo,
  type Role,
  type Seq,
  type ServerError,
  type SessionState,
  type SetGeometryOp,
  type SetOp,
  type TransformOp,
  type UndoResult,
  type Value,
} from '@linorahq/shared';
import { MAX_BATCH_EXTRAS, blockRoots, decodeBlock, inverseOfTransform, translated } from '@linorahq/doc';
import { realTimers, type Timers } from './env.ts';
import { PendingKeys } from './pending.ts';
import { PeerMap } from './presence.ts';
import { UndoStack, compactInverse } from './undo.ts';
import { bulkWrites, createsNodes, geometryColumn, indexOfId, isBulkGeometry, isStructural, valueEq } from './values.ts';

// ---------------------------------------------------------------- transport contract

/** What a session needs from its transport (one page subscription). */
export interface RoomLink {
  readonly clientId: number;
  readonly role: Role;
  /** Server room number of the current subscription (-1 while not subscribed). */
  readonly room: number;
  /** Strictly increasing per clientId, across the pages of one connection. */
  nextClientSeq(): ClientSeq;
  /** Next counter in this client's node-id space (shared by the pages of one connection). */
  nextCounter(): number;
  /** Sends one OPS batch: `count` ops already encoded back to back in `opBytes` (codec.ts op layout). */
  sendOps(clientSeq: ClientSeq, count: number, opBytes: Uint8Array): void;
  /** Throttled by the link (PresenceThrottle). */
  setPresence(p: PresenceUpdate): void;
  /** Subscribe again from the session's resume point (after a reload or a seq gap). */
  resubscribe(): void;
  close(): void;
}

/** Events a link delivers to its session, in socket order. */
export interface RoomSink {
  onConnecting(): void;
  onSubscribed(peers: readonly PeerInfo[], others: number): void;
  onSynced(seq: Seq): void;
  onAck(clientSeq: ClientSeq, seq: Seq, rejected: readonly Rejection[]): void;
  onBroadcast(seq: Seq, client: number, ops: Op[]): void;
  onPresence(others: number, entries: readonly { client: number; presence: PresenceUpdate }[]): void;
  onPeerJoined(peer: PeerInfo): void;
  onPeerLeft(clientId: number): void;
  onDisconnected(): void;
  onRoomError(err: ServerError): void;
  onRole(role: Role): void;
  /** The link will not reconnect (access revoked, file deleted, version mismatch, closed). */
  onLinkClosed(reason: string): void;
  /** Where a (re)subscription starts. */
  resumeFrom(): { sinceSeq: Seq; pendingFromClientSeq?: ClientSeq };
}

// ---------------------------------------------------------------- internal records

interface CommitRec {
  remaining: number;
  seq: Seq;
  rejected: Rejection[];
  resolve: ((v: { seq: Seq; rejected: Rejection[] }) => void) | null;
  /** Chunks per committed op when big bulk ops were split (an op is rejected only if all its chunks are). */
  parts: Uint32Array | null;
}

/** Most ids one TRANSFORM / SET_GEOMETRY op carries; bigger ones are split at commit (ADR 0103). */
export const BULK_CHUNK_IDS = 262_144;

/** Commit verdicts per committed op: a split bulk op counts as rejected only when every chunk was. */
function foldRejections(rejected: readonly Rejection[], parts: Uint32Array | null): Rejection[] {
  if (!parts) return rejected.slice().sort((x, y) => x.index - y.index);
  const count = new Map<number, Rejection & { n: number }>();
  for (const r of rejected) {
    const c = count.get(r.index);
    if (c) c.n++;
    else count.set(r.index, { index: r.index, reason: r.reason, n: 1 });
  }
  const out: Rejection[] = [];
  for (const c of count.values()) if (c.n >= parts[c.index]) out.push({ index: c.index, reason: c.reason });
  return out.sort((x, y) => x.index - y.index);
}

interface PendingOp {
  op: Op;
  batch: LocalBatch;
  /** Index inside the sent batch (-1 while unsent). */
  index: number;
  commit: CommitRec | null;
  commitIndex: number;
  /** Ops (applied as 'sequenced') that undo this op's structural effect; null for plain SETs or while failing. */
  revert: Op[] | null;
  /** 0 = predicted accepted, else the predicted RejectReason. */
  failing: number;
  /** Settled by the server (rejected, or already contained in the base snapshot): never re-applied. */
  dropped: boolean;
  /** Nodes a CREATE_BULK / RESTORE creates, decoded on first need (key settlement). */
  nodes: readonly { id: NodeId; props: readonly PropValue[] }[] | null;
  /**
   * Bit set (1 << verdict, bit 0 = pass) of every prediction made since the op was first sent: the
   * verdicts the server may have given, wherever in that window it evaluated the batch.
   */
  seen: number;
}

class LocalBatch {
  clientSeq: ClientSeq = 0;
  ops: PendingOp[] = [];
  opBytes: Uint8Array | null = null;
  offsets: Uint32Array | null = null;
  /** Bumped by every structural or creating op appended while open (gesture coalescing barrier). */
  barrier = 0;
  /** Subscription epoch of the first send: an ACK received in a later epoch may be a dedupe ACK. */
  epoch = 0;
  /**
   * A reload happened while this batch was in flight: the replica jumped over server states the batch
   * may have been evaluated in, so it made no prediction there to compare a dedupe verdict with.
   */
  skipped = false;
}

interface ApplyOutcome {
  verdicts: Uint8Array;
  reverts: (Op[] | null)[];
  /** Inverse of everything applied, in apply order (undo entry). */
  undo: Op[];
}

export interface SessionStats {
  /** Server rejections of ops the client predicted to be accepted (rolled back). */
  unexpectedRejections: number;
  /**
   * Older batches retired when a newer one settled (their ACK was lost with a connection): the server
   * processed them before the newer one, so whatever they changed is already canonical.
   */
  retired: number;
  /**
   * Rejections on a dedupe ACK (the batch was sent before a reconnect) that match a prediction the
   * client made after sending: the server evaluated the batch earlier than the client's current state
   * (no broadcast places an all-rejected batch). Rolled back like any rejection; not a misprediction.
   */
  staleVerdicts: number;
  /** Ops the server accepted that the client predicted to fail (page reloaded). */
  mismatches: number;
  /** Full rebases caused by remote structural batches. */
  rebases: number;
  /** Page reloads (snapshot_stale, seq gaps, mismatches). */
  reloads: number;
  /** Own batches recognised in a catch-up tail after a reconnect. */
  tailResolved: number;
  batchesSent: number;
}

export interface ReplicaSessionOptions {
  fileId: FileId;
  pageId: PageId;
  doc: DocCore;
  link: (sink: RoomSink) => RoomLink;
  /** Fresh replica at a newer seq (snapshot download). Without it the session cannot resync (local sessions). */
  reload?: () => Promise<DocCore>;
  timers?: Timers;
  /** Minimum spacing of OPS flushes (default one frame). */
  flushIntervalMs?: number;
  maxInflight?: number;
  maxMessageBytes?: number;
}

const FRAME_MS = 16;
const RETRY_DEFAULT_MS = 1000;
const NOT_WRITTEN = Symbol('not-written');

/** A known prop's value when absent (undefined for props without a scalar default, e.g. points). */
function propDefault(p: PropId): Value | undefined {
  const d = propInfo(p)?.default;
  return d === null || d === undefined ? undefined : d;
}

function hasParentIndex(op: SetOp): boolean {
  for (const pv of op.props) if (pv.p === Prop.PARENT_INDEX) return true;
  return false;
}

function bytesEqualRange(a: Uint8Array, start: number, end: number, b: Uint8Array): boolean {
  if (end - start !== b.length) return false;
  for (let i = 0; i < b.length; i++) if (a[start + i] !== b[i]) return false;
  return true;
}

function resolveCommit(rec: CommitRec): void {
  if (!rec.resolve) return;
  rec.resolve({ seq: rec.seq, rejected: foldRejections(rec.rejected, rec.parts) });
  rec.resolve = null;
}

// ---------------------------------------------------------------- session

export class ReplicaSession implements DocSession, RoomSink {
  readonly fileId: FileId;
  readonly pageId: PageId;
  doc: DocCore;
  readonly stats: SessionStats = { unexpectedRejections: 0, retired: 0, staleVerdicts: 0, mismatches: 0, rebases: 0, reloads: 0, tailResolved: 0, batchesSent: 0 };

  private readonly link: RoomLink;
  private readonly timers: Timers;
  private readonly reloader: (() => Promise<DocCore>) | null;
  private readonly flushInterval: number;
  private readonly maxInflight: number;
  private readonly maxMessageBytes: number;

  private _state: SessionState = 'connecting';
  private _role: Role;
  private closed = false;
  /** Last canonical seq reflected in the doc. */
  private lastSeq: Seq;
  /** Seq of the snapshot the doc was loaded from; acked batches at or below it are already in the doc. */
  private baseSeq: Seq;
  private live = false;
  /** Bumped by every `subscribed`: batches first sent in an earlier epoch may get dedupe ACKs. */
  private epoch = 0;
  private resyncing = false;
  /** Between a resync and its new `subscribed`: frames of the old subscription are ignored. */
  private awaitingSubscribe = false;

  private readonly keys = new PendingKeys();
  private readonly inflight: LocalBatch[] = [];
  private open = new LocalBatch();
  private flushTimer: unknown = null;
  private lastFlushAt = -Infinity;
  private retryTimer: unknown = null;
  private blockedFrom: ClientSeq = 0;
  private readonly flushWaiters: { upTo: ClientSeq; resolve: () => void }[] = [];

  private readonly undoStack = new UndoStack();
  private readonly peerMap = new PeerMap();
  private readonly remoteCbs = new Set<(info: RemoteApplyInfo) => void>();
  private readonly peersCbs = new Set<() => void>();
  private readonly stateCbs = new Set<(s: SessionState) => void>();
  private readonly reloadCbs = new Set<(doc: DocCore) => void>();
  /** Why the session closed (when `state` is 'closed'). */
  closeReason = '';

  constructor(opts: ReplicaSessionOptions) {
    this.fileId = opts.fileId;
    this.pageId = opts.pageId;
    this.doc = opts.doc;
    this.timers = opts.timers ?? realTimers;
    this.reloader = opts.reload ?? null;
    this.flushInterval = opts.flushIntervalMs ?? FRAME_MS;
    this.maxInflight = opts.maxInflight ?? MAX_INFLIGHT_BATCHES;
    this.maxMessageBytes = opts.maxMessageBytes ?? MAX_MESSAGE_BYTES;
    this.lastSeq = this.baseSeq = opts.doc.seq;
    this.link = opts.link(this);
    this._role = this.link.role;
    this.peerMap.self = this.link.clientId;
  }

  // ---------------------------------------------------------------- DocSession

  get clientId(): number {
    return this.link.clientId;
  }

  get role(): Role {
    return this._role;
  }

  get state(): SessionState {
    return this._state;
  }

  get canUndo(): boolean {
    return this.undoStack.canUndo;
  }

  get canRedo(): boolean {
    return this.undoStack.canRedo;
  }

  /** Unacked batches + queued ops (0 when everything is durable). */
  get pendingCount(): number {
    let n = this.open.ops.length;
    for (const b of this.inflight) n += b.ops.length;
    return n;
  }

  newId(): NodeId {
    let id: NodeId;
    do id = makeNodeId(this.link.clientId, this.link.nextCounter());
    while (this.doc.has(id));
    return id;
  }

  commit(ops: readonly Op[], opts: CommitOptions = {}): CommitResult {
    const undoable = opts.undoable !== false;
    const res = this.commitInternal(ops, undoable, null);
    if (undoable && res.undo.length) this.undoStack.push({ label: opts.label ?? 'Edit', ops: res.undo });
    return { rejected: res.rejected, acked: res.acked };
  }

  beginGesture(): Gesture {
    return new SessionGesture(this);
  }

  undo(): UndoResult | null {
    const entry = this.undoStack.popUndo();
    if (!entry) return null;
    const res = this.commitInternal(entry.ops, true, null);
    this.undoStack.pushRedo({ label: entry.label, ops: res.undo });
    return { label: entry.label, ids: this.liveIdsOf(entry.ops) };
  }

  redo(): UndoResult | null {
    const entry = this.undoStack.popRedo();
    if (!entry) return null;
    const res = this.commitInternal(entry.ops, true, null);
    this.undoStack.pushUndoKeepRedo({ label: entry.label, ops: res.undo });
    return { label: entry.label, ids: this.liveIdsOf(entry.ops) };
  }

  setPresence(p: PresenceUpdate): void {
    if (this.closed) return;
    if (p.selection && p.selection.mode === 'ids' && p.selection.ids.length > SELECTION_MAX_IDS) {
      p = { ...p, selection: { mode: 'bounds', count: p.selection.ids.length, bounds: this.unionBounds(p.selection.ids) } };
    }
    if (this.peerMap.setLocal(p)) this.emitPeers();
    this.link.setPresence(p);
  }

  peers(): ReadonlyMap<number, PeerState> {
    return this.peerMap.peers;
  }

  /** Present peers not listed in `peers()` (large rooms), shown as "+N". */
  get otherPeers(): number {
    return this.peerMap.others;
  }

  onRemote(cb: (info: RemoteApplyInfo) => void): () => void {
    this.remoteCbs.add(cb);
    return () => this.remoteCbs.delete(cb);
  }

  onPeers(cb: () => void): () => void {
    this.peersCbs.add(cb);
    return () => this.peersCbs.delete(cb);
  }

  onState(cb: (s: SessionState) => void): () => void {
    this.stateCbs.add(cb);
    return () => this.stateCbs.delete(cb);
  }

  /**
   * The page was reloaded from a fresh snapshot (snapshot_stale, seq gap, verdict mismatch): `doc` is a
   * new DocCore with this client's pending edits re-applied. Rebuild anything derived from the old one.
   */
  onReload(cb: (doc: DocCore) => void): () => void {
    this.reloadCbs.add(cb);
    return () => this.reloadCbs.delete(cb);
  }

  flush(): Promise<void> {
    if (this.closed || this.pendingCount === 0) return Promise.resolve();
    this.sendOpen(true);
    const upTo = this.open.ops.length ? Number.MAX_SAFE_INTEGER : this.inflight[this.inflight.length - 1].clientSeq;
    return new Promise((resolve) => this.flushWaiters.push({ upTo, resolve }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.live = false;
    for (const t of [this.flushTimer, this.retryTimer]) if (t !== null) this.timers.clearTimeout(t);
    this.flushTimer = this.retryTimer = null;
    this.link.close();
    this.peerMap.clear();
    for (const w of this.flushWaiters.splice(0)) w.resolve();
    this.settleAllCommits();
    this.setState('closed');
  }

  /** @internal Gestures: one undo step for the whole gesture. */
  pushUndo(label: string, ops: Op[]): void {
    this.undoStack.push({ label, ops });
  }

  /** @internal Gestures: shows a value locally without queueing it (held blob props). */
  applyUnqueued(ops: readonly Op[]): void {
    this.doc.apply(ops, { origin: 'sequenced', client: this.link.clientId });
  }

  /** @internal */
  get clock(): Timers {
    return this.timers;
  }

  // ---------------------------------------------------------------- local apply

  /** @internal Applies ops optimistically and queues them. Used by commit, undo/redo and gestures. */
  commitInternal(ops: readonly Op[], wantUndo: boolean, gesture: SessionGesture | null): { rejected: Rejection[]; acked: Promise<{ seq: Seq; rejected: Rejection[] }>; undo: Op[] } {
    if (this.closed || !canEdit(this._role)) {
      const rejected = ops.map((_op, index) => ({ index, reason: Reject.NOT_ALLOWED as RejectReason }));
      return { rejected, acked: Promise.resolve({ seq: 0, rejected }), undo: [] };
    }
    const split = this.splitBulk(ops);
    const origin = split ? split.origin : null;
    if (split) ops = split.ops;
    const shadows = this.captureShadows(ops);
    const out = this.applyOps(ops, wantUndo);
    const local: Rejection[] = [];
    for (let i = 0; i < ops.length; i++) if (out.verdicts[i]) local.push({ index: origin ? origin[i] : i, reason: out.verdicts[i] as RejectReason });
    const parts = split ? split.parts : null;
    const rejected = foldRejections(local, parts);
    const rec: CommitRec = { remaining: 0, seq: 0, rejected: [], resolve: null, parts };
    const acked = new Promise<{ seq: Seq; rejected: Rejection[] }>((resolve) => (rec.resolve = resolve));
    for (let i = 0; i < ops.length; i++) {
      if (out.verdicts[i]) continue;
      const op = ops[i];
      if (gesture && op.k === OpKind.SET && !hasParentIndex(op) && gesture.coalesce(op, this.open)) {
        this.trackKeys(op, shadows, this.open);
        continue;
      }
      const p: PendingOp = { op, batch: this.open, index: -1, commit: rec, commitIndex: origin ? origin[i] : i, revert: out.reverts[i], failing: 0, dropped: false, nodes: null, seen: 1 };
      this.open.ops.push(p);
      rec.remaining++;
      if (op.k === OpKind.SET) {
        this.trackKeys(op, shadows, this.open);
        if (gesture && !hasParentIndex(op)) gesture.remember(op, p, this.open);
      } else if (this.keys.size && createsNodes(op)) {
        // a create/restore writes every prop of its nodes: it becomes the latest writer of their pending keys
        this.forCreatedKeys(p, (id, prop) => {
          const e = this.keys.get(id, prop)!;
          e.last = this.open;
          e.live = true;
        });
      }
      if (isStructural(op) || createsNodes(op) || isBulkGeometry(op)) this.open.barrier++;
    }
    if (rec.remaining === 0) rec.resolve!({ seq: 0, rejected });
    else rec.rejected = local.slice();
    if (this.open.ops.length) this.scheduleFlush();
    return { rejected, acked, undo: out.undo };
  }

  /** Canonical values of keys about to get their first pending write (read before applying). */
  private captureShadows(ops: readonly Op[]): Map<NodeId, Map<PropId, Value | undefined>> {
    const out = new Map<NodeId, Map<PropId, Value | undefined>>();
    for (const op of ops) {
      if (op.k !== OpKind.SET) continue;
      for (const pv of op.props) {
        if (pv.p === Prop.PARENT_INDEX || this.keys.get(op.id, pv.p)) continue;
        let m = out.get(op.id);
        if (!m) {
          m = new Map();
          out.set(op.id, m);
        }
        if (!m.has(pv.p)) m.set(pv.p, this.canonicalUnderBulk(op.id, pv.p) ?? this.doc.get(op.id, pv.p));
      }
    }
    return out;
  }

  /**
   * A geometry value of `id` without the effect of our pending bulk ops: the old value recorded in the
   * exact revert of the earliest pending TRANSFORM / SET_GEOMETRY that wrote it. Undefined when none did.
   */
  private canonicalUnderBulk(id: NodeId, prop: PropId): Value | undefined {
    const col = geometryColumn(prop);
    if (col === undefined || !this.bulkPending) return undefined;
    for (const b of this.allBatches()) {
      for (const p of b.ops) {
        if (p.dropped || p.failing || !p.revert || !isBulkGeometry(p.op) || !bulkWrites(p.op, prop)) continue;
        const r = p.revert[0] as SetGeometryOp;
        const vals = r[col];
        const i = vals ? indexOfId(r.ids, id) : -1;
        if (i >= 0) return vals![i];
      }
    }
    return undefined;
  }

  /** True while any of our TRANSFORM / SET_GEOMETRY ops is unsettled (cheap guard for the bulk paths). */
  private get bulkPending(): boolean {
    for (const b of this.allBatches()) for (const p of b.ops) if (!p.dropped && isBulkGeometry(p.op)) return true;
    return false;
  }

  /** True when a pending (predicted-pass) bulk op outside `skip` writes `id`'s geometry. */
  private bulkTouches(id: NodeId, prop: PropId | -1, skip: LocalBatch | null): boolean {
    for (const b of this.allBatches()) {
      if (b === skip) continue;
      for (const p of b.ops) {
        if (p.dropped || p.failing || !isBulkGeometry(p.op)) continue;
        if (prop !== -1 && !bulkWrites(p.op, prop)) continue;
        if (indexOfId(p.op.ids, id) >= 0) return true;
      }
    }
    return false;
  }

  /**
   * Splits TRANSFORM / SET_GEOMETRY ops with more than BULK_CHUNK_IDS ids (or more than fit one message)
   * into id-range chunks; each chunk is an independent op with the same effect on its ids. Null when
   * nothing needs splitting. `origin[i]` = committed op index of chunk i, `parts[k]` = chunks of op k.
   */
  private splitBulk(ops: readonly Op[]): { ops: Op[]; origin: Uint32Array; parts: Uint32Array } | null {
    let need = false;
    for (const op of ops) if (isBulkGeometry(op) && op.ids.length > this.bulkChunk(op)) need = true;
    if (!need) return null;
    const out: Op[] = [];
    const origin: number[] = [];
    const parts = new Uint32Array(ops.length);
    for (let k = 0; k < ops.length; k++) {
      const op = ops[k];
      if (!isBulkGeometry(op) || op.ids.length <= this.bulkChunk(op)) {
        out.push(op);
        origin.push(k);
        parts[k] = 1;
        continue;
      }
      const size = this.bulkChunk(op);
      for (let a = 0; a < op.ids.length; a += size) {
        const e = Math.min(op.ids.length, a + size);
        if (op.k === OpKind.TRANSFORM) out.push({ k: OpKind.TRANSFORM, ids: op.ids.subarray(a, e), dx: op.dx, dy: op.dy });
        else {
          const c: SetGeometryOp = { k: OpKind.SET_GEOMETRY, ids: op.ids.subarray(a, e) };
          if (op.x) c.x = op.x.subarray(a, e);
          if (op.y) c.y = op.y.subarray(a, e);
          if (op.w) c.w = op.w.subarray(a, e);
          if (op.h) c.h = op.h.subarray(a, e);
          if (op.rotation) c.rotation = op.rotation.subarray(a, e);
          out.push(c);
        }
        origin.push(k);
        parts[k]++;
      }
    }
    return { ops: out, origin: Uint32Array.from(origin), parts };
  }

  /** Ids per chunk: worst case 8 B per id delta plus 4 B per column must fit one message. */
  private bulkChunk(op: TransformOp | SetGeometryOp): number {
    let cols = 0;
    if (op.k === OpKind.SET_GEOMETRY) for (const c of [op.x, op.y, op.w, op.h, op.rotation]) if (c) cols++;
    return Math.max(1, Math.min(BULK_CHUNK_IDS, Math.floor((this.maxMessageBytes - 1024) / (8 + 4 * cols))));
  }

  private trackKeys(op: SetOp, shadows: Map<NodeId, Map<PropId, Value | undefined>>, batch: LocalBatch): void {
    for (const pv of op.props) {
      if (pv.p === Prop.PARENT_INDEX) continue;
      const e = this.keys.ensure(op.id, pv.p, shadows.get(op.id)?.get(pv.p), this.lastSeq, batch);
      e.last = batch;
      e.live = true;
    }
  }

  /** Nodes created by a CREATE / CREATE_BULK / RESTORE op. */
  private createdNodes(p: PendingOp): readonly { id: NodeId; props: readonly PropValue[] }[] {
    const op = p.op;
    if (op.k === OpKind.CREATE) return [op];
    if (op.k !== OpKind.CREATE_BULK && op.k !== OpKind.RESTORE) return [];
    if (!p.nodes) {
      try {
        p.nodes = decodeBlock(op.block).nodes;
      } catch {
        p.nodes = [];
      }
    }
    return p.nodes;
  }

  /** Calls fn for every pending key on a node this creating op creates, with the value it writes there. */
  private forCreatedKeys(p: PendingOp, fn: (id: NodeId, prop: PropId, value: Value | undefined) => void): void {
    if (!this.keys.size || !createsNodes(p.op)) return;
    for (const n of this.createdNodes(p)) {
      if (!this.keys.hasNode(n.id)) continue;
      this.keys.forEachNode((id, props) => {
        if (id !== n.id) return;
        for (const prop of props.keys()) {
          let v: Value | undefined = propDefault(prop);
          for (const pv of n.props) if (pv.p === prop) v = pv.v; // the last write of a prop wins, as in apply
          fn(id, prop, v);
        }
      });
    }
  }

  /**
   * Validates and applies ops with the server's rules ('local'), op by op in order. Structural ops
   * (DELETE, CREATE_BULK, RESTORE, SET with PARENT_INDEX) are applied alone so each gets its own revert,
   * taken from the state right before it; runs of CREATE and plain SET are applied in one call.
   */
  private applyOps(ops: readonly Op[], wantUndo: boolean, reapply = false): ApplyOutcome {
    const doc = this.doc;
    const client = this.link.clientId;
    const n = ops.length;
    const verdicts = new Uint8Array(n);
    const reverts: (Op[] | null)[] = new Array(n).fill(null);
    const undoParts: Op[][] = [];
    const alone = (op: Op) => op.k === OpKind.DELETE || op.k === OpKind.CREATE_BULK || op.k === OpKind.RESTORE || isBulkGeometry(op) || (op.k === OpKind.SET && hasParentIndex(op));
    let i = 0;
    while (i < n) {
      const op = ops[i];
      if (alone(op)) {
        if (op.k === OpKind.SET) {
          const parent = doc.parentOf(op.id);
          const old: ParentIndex | null = parent >= 0 ? { parent, key: doc.keyOf(op.id) } : null;
          const r = doc.apply([op], { origin: 'local', client, inverse: wantUndo });
          if (r.rejected.length) verdicts[i] = r.rejected[0].reason;
          else {
            if (old) reverts[i] = [{ k: OpKind.SET, id: op.id, props: [{ p: Prop.PARENT_INDEX, v: old }] }];
            if (wantUndo && r.inverse) undoParts.push(r.inverse);
          }
        } else {
          let r = doc.apply([op], { origin: 'local', client, inverse: true });
          // Re-applying a pending RESTORE: it passed when committed, so the server holds the tombstones of
          // any other client's ids in it. A reloaded replica has none (snapshots carry no tombstones), so
          // only the structural checks are meaningful here, as on the server.
          if (reapply && op.k === OpKind.RESTORE && r.rejected.length && r.rejected[0].reason === Reject.FOREIGN_ID) {
            r = doc.apply([op], { origin: 'sequenced', client, inverse: true });
          }
          if (r.rejected.length) verdicts[i] = r.rejected[0].reason;
          else {
            reverts[i] = r.inverse;
            if (wantUndo && r.inverse) {
              // undo of a move is relative (ADR 0103): the opposite move of the nodes it moved
              if (op.k === OpKind.TRANSFORM) undoParts.push([inverseOfTransform({ k: OpKind.TRANSFORM, ids: (r.inverse[0] as SetGeometryOp).ids, dx: op.dx, dy: op.dy })]);
              else undoParts.push(r.inverse);
            }
          }
        }
        i++;
        continue;
      }
      let j = i;
      while (j < n && !alone(ops[j])) j++;
      const run = i === 0 && j === n ? ops : ops.slice(i, j);
      const r = doc.apply(run, { origin: 'local', client, inverse: wantUndo });
      for (const rj of r.rejected) verdicts[i + rj.index] = rj.reason;
      for (let k = i; k < j; k++) {
        const o = ops[k];
        if (!verdicts[k] && o.k === OpKind.CREATE) reverts[k] = [{ k: OpKind.DELETE, ids: [o.id] }];
      }
      if (wantUndo && r.inverse && r.inverse.length) undoParts.push(r.inverse);
      i = j;
    }
    const undo: Op[] = [];
    for (let k = undoParts.length - 1; k >= 0; k--) for (const op of undoParts[k]) undo.push(op);
    return { verdicts, reverts, undo };
  }

  // ---------------------------------------------------------------- sending

  private scheduleFlush(): void {
    if (this.flushTimer !== null || this.closed) return;
    const wait = Math.max(0, this.lastFlushAt + this.flushInterval - this.timers.now());
    this.flushTimer = this.timers.setTimeout(() => {
      this.flushTimer = null;
      this.sendOpen(false);
    }, wait);
  }

  /** Seals the open batch into one or more OPS messages and sends them (backpressure: 64 in flight). */
  private sendOpen(force: boolean): void {
    if (!this.live || this.blockedFrom || this.open.ops.length === 0) return;
    if (this.inflight.length >= this.maxInflight) return;
    if (!force && this.timers.now() < this.lastFlushAt + this.flushInterval) {
      this.scheduleFlush();
      return;
    }
    this.lastFlushAt = this.timers.now();
    const sealed = this.open;
    this.open = new LocalBatch();
    for (const b of this.split(sealed)) {
      b.clientSeq = this.link.nextClientSeq();
      b.epoch = this.epoch;
      for (const p of b.ops) p.seen = 1 << p.failing;
      this.inflight.push(b);
      this.sendBatch(b);
    }
  }

  private sendBatch(b: LocalBatch): void {
    this.stats.batchesSent++;
    this.link.sendOps(b.clientSeq, b.ops.length, b.opBytes!);
  }

  /** Encodes a batch, splitting it at op boundaries to respect MAX_MESSAGE_BYTES / MAX_OPS_PER_BATCH. */
  private split(batch: LocalBatch): LocalBatch[] {
    const limit = this.maxMessageBytes - 32;
    const out: LocalBatch[] = [];
    let cur = batch;
    let w = new ByteWriter(1024);
    let offsets: number[] = [0];
    const seal = () => {
      cur.opBytes = w.finish();
      cur.offsets = Uint32Array.from(offsets);
      out.push(cur);
    };
    const ops = batch.ops;
    batch.ops = [];
    let extras = 0;
    for (const p of ops) {
      const before = w.len;
      writeOp(w, p.op);
      const ex = p.op.k === OpKind.DELETE || isBulkGeometry(p.op) ? p.op.ids.length : 0;
      if (cur.ops.length > 0 && (w.len > limit || cur.ops.length >= MAX_OPS_PER_BATCH || extras + ex > MAX_BATCH_EXTRAS)) {
        extras = 0;
        // move the op that overflowed into a fresh batch
        const opBytes = w.buf.slice(before, w.len);
        w.len = before;
        seal();
        cur = new LocalBatch();
        w = new ByteWriter(Math.max(1024, opBytes.length * 2));
        w.raw(opBytes);
        offsets = [0];
      }
      extras += ex;
      p.batch = cur;
      p.index = cur.ops.length;
      cur.ops.push(p);
      offsets.push(w.len);
    }
    seal();
    if (out.length > 1) {
      // keys whose latest write moved to a later part
      for (let k = 1; k < out.length; k++) {
        for (const p of out[k].ops) {
          if (p.op.k !== OpKind.SET) continue;
          for (const pv of p.op.props) {
            const e = this.keys.get(p.op.id, pv.p);
            if (e && (e.last === batch || out.includes(e.last as LocalBatch))) e.last = out[k];
          }
        }
      }
    }
    return out;
  }

  private resendFrom(clientSeq: ClientSeq): void {
    for (const b of this.inflight) if (b.clientSeq >= clientSeq) this.sendBatch(b);
  }

  /** The batch the server refused first was answered: resend the later ones it refused, then go on. */
  private unblock(): void {
    const from = this.blockedFrom;
    this.blockedFrom = 0;
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (!this.live) return;
    this.resendFrom(from + 1);
    this.sendOpen(true);
  }

  // ---------------------------------------------------------------- RoomSink: link events

  onConnecting(): void {
    if (!this.closed && !this.resyncing) this.setState('connecting');
  }

  onSubscribed(peers: readonly PeerInfo[], others: number): void {
    if (this.closed) return;
    this.awaitingSubscribe = false;
    this.epoch++;
    this.peerMap.self = this.link.clientId;
    this.peerMap.reset(peers, others);
    this.setState('syncing');
    this.emitPeers();
  }

  onSynced(seq: Seq): void {
    if (this.closed || this.awaitingSubscribe) return;
    if (seq > this.lastSeq) {
      // the tail ended past what we applied: something was skipped
      this.resync();
      return;
    }
    this.live = true;
    this.setState('live');
    if (!this.blockedFrom) {
      this.resendFrom(0);
      this.sendOpen(true);
    }
  }

  onAck(clientSeq: ClientSeq, seq: Seq, rejected: readonly Rejection[]): void {
    if (this.closed || this.awaitingSubscribe) return;
    const b = this.inflight.find((x) => x.clientSeq === clientSeq);
    if (!b) return; // already settled (tail) or a duplicate
    const verdicts = new Map<number, number>();
    for (const r of rejected) verdicts.set(r.index, r.reason);
    this.settle(b, seq, verdicts);
  }

  onBroadcast(seq: Seq, client: number, ops: Op[]): void {
    if (this.closed || this.awaitingSubscribe) return;
    if (seq <= this.lastSeq) return;
    if (seq !== this.lastSeq + 1) {
      this.resync();
      return;
    }
    if (client === this.link.clientId && this.settleFromTail(seq, ops)) return;
    const needRebase = this.pendingCount > 0 && this.remoteNeedsRebase(ops);
    if (needRebase) this.rebase({ seq, client, ops });
    else this.applyRemoteMasked(seq, client, ops);
    this.emitRemote(seq, client);
  }

  onPresence(others: number, entries: readonly { client: number; presence: PresenceUpdate }[]): void {
    if (this.closed) return;
    if (this.peerMap.applyBatch(others, entries)) this.emitPeers();
  }

  onPeerJoined(peer: PeerInfo): void {
    if (this.closed) return;
    this.peerMap.join(peer);
    this.emitPeers();
  }

  onPeerLeft(clientId: number): void {
    if (this.closed) return;
    if (this.peerMap.leave(clientId)) this.emitPeers();
  }

  onDisconnected(): void {
    if (this.closed) return;
    this.live = false;
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.blockedFrom = 0;
    this.peerMap.clear();
    this.emitPeers();
    if (!this.resyncing) this.setState('offline');
  }

  onRoomError(err: ServerError): void {
    if (this.closed) return;
    switch (err.code) {
      case 'snapshot_stale':
      case 'seq_ahead':
        this.resync();
        return;
      case 'busy':
      case 'rate_limited': {
        // ADR 0202 retry floor: the server refuses every later batch until j comes back. Resend only j
        // after retryAfterMs (server-driven, honoured as given); the later ones follow its ACK
        // (unblock). Resending the whole tail would multiply the server's work under overload.
        const j = err.clientSeq;
        if (j === undefined) return;
        if (this.blockedFrom && j > this.blockedFrom) return; // a later batch refused by the floor
        this.blockedFrom = j;
        if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer);
        this.retryTimer = this.timers.setTimeout(() => {
          this.retryTimer = null;
          if (!this.live || this.blockedFrom !== j) return;
          const b = this.inflight.find((x) => x.clientSeq === j);
          if (b) this.sendBatch(b);
          else this.unblock();
        }, err.retryAfterMs ?? RETRY_DEFAULT_MS);
        return;
      }
      case 'read_only':
        this.onRole('viewer');
        return;
      case 'protocol_error':
      case 'too_large': {
        const b = err.clientSeq === undefined ? undefined : this.inflight.find((x) => x.clientSeq === err.clientSeq);
        if (!b) return;
        const all = new Map<number, number>();
        for (let i = 0; i < b.ops.length; i++) all.set(i, Reject.BAD_VALUE);
        this.settle(b, 0, all);
        return;
      }
      case 'not_found':
      case 'forbidden':
      case 'room_full':
        this.fail(err.code);
        return;
      default:
        return;
    }
  }

  onRole(role: Role): void {
    if (this.closed || role === this._role) return;
    this._role = role;
    if (!canEdit(role)) this.abandonAll(Reject.NOT_ALLOWED);
    this.emitState();
  }

  onLinkClosed(reason: string): void {
    this.fail(reason);
  }

  resumeFrom(): { sinceSeq: Seq; pendingFromClientSeq?: ClientSeq } {
    const first = this.inflight[0];
    return first ? { sinceSeq: this.lastSeq, pendingFromClientSeq: first.clientSeq } : { sinceSeq: this.lastSeq };
  }

  // ---------------------------------------------------------------- remote apply

  /**
   * A remote batch needs a full rebase (revert pending, apply, re-apply) when:
   * - it changes structure (DELETE, RESTORE, PARENT_INDEX, CREATE_BULK);
   * - one of our pending DELETEs is predicted to pass: its revert block is a copy of the subtree taken when
   *   it was applied, and remote ops landing in that subtree (directly, or under nodes our own pending undo
   *   restored) would be missing from it; re-applying recaptures the block. Pending deletes live for about
   *   one round trip, so this stays rare;
   * - it creates nodes while some pending op is predicted to fail (it may pass now).
   */
  private remoteNeedsRebase(ops: readonly Op[]): boolean {
    let creates = false;
    const bulk = this.bulkPending;
    for (const op of ops) {
      if (isStructural(op) || op.k === OpKind.CREATE_BULK) return true;
      // a remote bulk op writes many keys at once (relative for TRANSFORM): settle shadows by rebasing
      if (isBulkGeometry(op)) return true;
      if (op.k === OpKind.CREATE) creates = true;
      // our pending bulk op is applied over the canonical geometry of its nodes: a remote write to it
      // must land underneath (and a TRANSFORM then moves the new value)
      if (bulk && op.k === OpKind.SET) for (const pv of op.props) if (geometryColumn(pv.p) !== undefined && this.bulkTouches(op.id, pv.p, null)) return true;
    }
    for (const b of this.allBatches()) {
      for (const p of b.ops) {
        if (p.dropped) continue;
        if (p.op.k === OpKind.DELETE && !p.failing) return true;
        if (creates && p.failing) return true;
      }
    }
    return false;
  }

  /** Property-only remote batch: writes to keys with a live pending write update only the shadow. */
  private applyRemoteMasked(seq: Seq, client: number, ops: Op[]): void {
    let out: Op[] = ops;
    if (this.keys.size) {
      out = [];
      for (const op of ops) {
        if (op.k !== OpKind.SET || !this.keys.hasNode(op.id)) {
          out.push(op);
          continue;
        }
        const props = [];
        for (const pv of op.props) {
          const e = this.keys.get(op.id, pv.p);
          if (e) {
            e.shadow = pv.v;
            e.shadowSeq = seq;
            if (e.live) continue;
          }
          props.push(pv);
        }
        if (props.length === op.props.length) out.push(op);
        else if (props.length) out.push({ k: OpKind.SET, id: op.id, props });
      }
    }
    if (out.length) this.doc.apply(out, { origin: 'sequenced', client });
    this.setSeq(seq);
  }

  /**
   * Revert every pending op, apply the remote batch (if any) to the canonical state, re-apply the
   * pending ops that are not settled with local validation, and recompute predictions and live keys.
   */
  private rebase(remote: { seq: Seq; client: number; ops: Op[] } | null): void {
    this.stats.rebases++;
    const doc = this.doc;
    const client = this.link.clientId;
    const batches = this.allBatches();
    for (let bi = batches.length - 1; bi >= 0; bi--) {
      const ops = batches[bi].ops;
      for (let i = ops.length - 1; i >= 0; i--) {
        const p = ops[i];
        if (!p.failing && p.revert) doc.apply(p.revert, { origin: 'sequenced', client });
        p.revert = null;
      }
    }
    this.writeShadows();
    if (remote) {
      doc.apply(remote.ops, { origin: 'sequenced', client: remote.client });
      this.setSeq(remote.seq);
      // canonical values may have changed under pending keys (remote SET, RESTORE). Nodes absent from the
      // canonical state are created by our own pending ops: their shadow is the value our create sets.
      this.keys.forEach((id, prop, e) => {
        const cur = doc.get(id, prop);
        if (cur !== undefined && !valueEq(cur, e.shadow)) {
          e.shadow = cur;
          e.shadowSeq = remote.seq;
        }
      });
    }
    this.reapplyPending();
  }

  /** Writes every pending key's canonical value into the doc (one SET per node). */
  private writeShadows(): void {
    const doc = this.doc;
    const fixes: Op[] = [];
    this.keys.forEachNode((id, props) => {
      if (!doc.has(id)) return;
      const set = [];
      for (const [p, e] of props) if (e.shadow !== undefined && !valueEq(doc.get(id, p), e.shadow)) set.push({ p, v: e.shadow });
      if (set.length) fixes.push({ k: OpKind.SET, id, props: set });
    });
    if (fixes.length) doc.apply(fixes, { origin: 'sequenced', client: this.link.clientId });
  }

  private reapplyPending(): void {
    const list: PendingOp[] = [];
    for (const b of this.allBatches()) for (const p of b.ops) if (!p.dropped) list.push(p);
    this.keys.forEach((_id, _p, e) => (e.live = false));
    if (!list.length) return;
    const out = this.applyOps(
      list.map((p) => p.op),
      false,
      true,
    );
    for (let k = 0; k < list.length; k++) {
      const p = list[k];
      p.failing = out.verdicts[k];
      p.seen |= 1 << p.failing;
      p.revert = out.reverts[k];
      if (p.failing) continue;
      if (p.op.k === OpKind.SET) {
        for (const pv of p.op.props) {
          const e = this.keys.get(p.op.id, pv.p);
          if (e) e.live = true;
        }
      } else {
        this.forCreatedKeys(p, (id, prop) => {
          const e = this.keys.get(id, prop);
          if (e) e.live = true;
        });
      }
    }
  }

  /** A broadcast of our own batch in a catch-up tail: settle the unacked batch it came from. */
  private settleFromTail(seq: Seq, ops: readonly Op[]): boolean {
    const enc: Uint8Array[] = [];
    const w = new ByteWriter(256);
    for (const op of ops) {
      w.len = 0;
      writeOp(w, op);
      enc.push(w.buf.slice(0, w.len));
    }
    for (const b of this.inflight) {
      if (!b.opBytes || !b.offsets) continue;
      let k = 0;
      const verdicts = new Map<number, number>();
      for (let i = 0; i < b.ops.length; i++) {
        if (k < enc.length && bytesEqualRange(b.opBytes, b.offsets[i], b.offsets[i + 1], enc[k])) k++;
        else verdicts.set(i, b.ops[i].failing || Reject.NODE_MISSING);
      }
      if (k === enc.length) {
        this.stats.tailResolved++;
        this.settle(b, seq, verdicts);
        this.emitRemote(seq, this.link.clientId);
        return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------- ACK settlement

  /**
   * Settles one of our batches. Any op of it that the replica shows but canonical state does not hold
   * (rejected by the server, or already contained in the snapshot the replica was rebuilt from and
   * re-applied on top of it) is removed with a full rebase. A plain SET has no revert of its own, but
   * later pending structural ops captured its value in theirs (a DELETE's RESTORE block copies the
   * subtree), so a direct value fix is not enough: the rebase recaptures every revert from canonical
   * values.
   */
  private settle(b: LocalBatch, seq: Seq, rejected: ReadonlyMap<number, number>): void {
    this.retireOlder(b);
    const inBase = seq > 0 && seq <= this.baseSeq;
    const outOfOrder = seq > 0 && !inBase && seq <= this.lastSeq;
    const maybeDedupe = b.epoch < this.epoch;
    let mismatch = false;
    let rollback = false;
    for (const p of b.ops) {
      const srv = rejected.get(p.index) ?? 0;
      if (inBase) {
        if (!p.failing) rollback = true;
      } else if (srv) {
        if (!p.failing) {
          if (maybeDedupe && (b.skipped || (p.seen & (1 << srv)) !== 0)) this.stats.staleVerdicts++;
          else this.stats.unexpectedRejections++;
          rollback = true;
        }
      } else if (p.failing) mismatch = true;
      else if (outOfOrder && p.revert) mismatch = true;
      p.dropped = srv !== 0 || inBase;
    }
    if (rollback) this.rebase(null);

    // settle property keys by last-writer-wins on seq: replay b's accepted writes to each pending key in
    // op order (SETs and creates absolute, TRANSFORM relative, SET_GEOMETRY absolute), starting from the
    // canonical value under them (the shadow)
    const written = new Map<NodeId, Map<PropId, Value | typeof NOT_WRITTEN>>();
    const put = (id: NodeId, prop: PropId, v: Value | typeof NOT_WRITTEN, accepted: boolean) => {
      let m = written.get(id);
      if (!m) written.set(id, (m = new Map()));
      if (accepted) m.set(prop, v);
      else if (!m.has(prop)) m.set(prop, NOT_WRITTEN);
    };
    for (const p of b.ops) {
      const accepted = !p.dropped || (inBase && !(rejected.get(p.index) ?? 0));
      if (createsNodes(p.op)) {
        this.forCreatedKeys(p, (id, prop, v) => put(id, prop, v === undefined ? NOT_WRITTEN : v, accepted));
        continue;
      }
      if (isBulkGeometry(p.op)) {
        if (!accepted || !this.keys.size) continue;
        const op = p.op;
        if (outOfOrder) mismatch = true; // relative writes do not settle by seq: reload
        this.keys.forEach((id, prop, e) => {
          if (!bulkWrites(op, prop)) return;
          const i = indexOfId(op.ids, id);
          if (i < 0) return;
          const col = geometryColumn(prop)!;
          const prev = written.get(id)?.get(prop);
          const base = prev === undefined || prev === NOT_WRITTEN ? e.shadow : prev;
          if (op.k === OpKind.TRANSFORM) {
            if (typeof base === 'number') put(id, prop, translated(base, col === 'x' ? op.dx : op.dy), true);
          } else put(id, prop, op[col]![i], true);
        });
        continue;
      }
      if (p.op.k !== OpKind.SET) continue;
      for (const pv of p.op.props) {
        if (pv.p === Prop.PARENT_INDEX) continue;
        put(p.op.id, pv.p, pv.v, accepted);
      }
    }
    const fixes: Op[] = [];
    for (const [id, props] of written) {
      const set = [];
      for (const [prop, v] of props) {
        const e = this.keys.get(id, prop);
        if (!e) continue;
        const ours = v !== NOT_WRITTEN && seq > e.shadowSeq;
        if (e.last === b) {
          // our accepted write lost to a newer remote one (an out-of-order dedupe ACK): later pending
          // reverts may hold our value, so only a reload is exact
          if (v !== NOT_WRITTEN && !ours && !inBase && this.hasPendingReverts(b)) mismatch = true;
          const canonical = ours ? (v as Value) : e.shadow;
          this.keys.delete(id, prop);
          // a later pending bulk op shows its effect over the canonical value (put there by a rebase or
          // a reload whenever it differed from ours): no direct fix
          if (canonical !== undefined && this.doc.has(id) && !valueEq(this.doc.get(id, prop), canonical) && !this.bulkTouches(id, prop, b)) set.push({ p: prop, v: canonical });
        } else if (ours) {
          e.shadow = v as Value;
          e.shadowSeq = seq;
        }
      }
      if (set.length) fixes.push({ k: OpKind.SET, id, props: set });
    }
    // no entry may outlive the batch it names (it would mask remote writes forever)
    this.keys.forEach((id, prop, e) => {
      if (e.last !== b) return;
      this.keys.delete(id, prop);
      if (e.shadow !== undefined && this.doc.has(id) && !valueEq(this.doc.get(id, prop), e.shadow) && !this.bulkTouches(id, prop, b)) fixes.push({ k: OpKind.SET, id, props: [{ p: prop, v: e.shadow }] });
    });
    if (fixes.length) this.doc.apply(fixes, { origin: 'sequenced', client: this.link.clientId });

    const idx = this.inflight.indexOf(b);
    if (idx >= 0) this.inflight.splice(idx, 1);
    if (seq === this.lastSeq + 1) this.setSeq(seq);
    else if (seq > this.lastSeq + 1) mismatch = true;

    for (const p of b.ops) {
      const rec = p.commit;
      if (!rec) continue;
      const srv = rejected.get(p.index) ?? 0;
      if (srv) rec.rejected.push({ index: p.commitIndex, reason: srv as RejectReason });
      if (seq > rec.seq) rec.seq = seq;
      if (--rec.remaining === 0) resolveCommit(rec);
    }
    this.notifyFlushed();
    if (this.blockedFrom && b.clientSeq >= this.blockedFrom) this.unblock();
    if (mismatch) {
      this.stats.mismatches++;
      this.resync();
      return;
    }
    if (this.open.ops.length) this.sendOpen(false);
  }

  /**
   * Batches settle in clientSeq order. A client's batches reach the server in that order, and the server
   * never processes a clientSeq below the highest it processed (ADR 0202). So when `b` settles (ACK or
   * own broadcast in a tail), every older batch still in flight was processed before it and its ACK was
   * lost with a connection. It cannot have accepted ops after the replica's resume point (they would
   * have come first in the tail), so whatever it accepted is already in the canonical state (the
   * snapshot the replica was rebuilt from), or it accepted nothing. Re-applying it on top would apply it
   * twice and skew the predictions of every later op. Retire it: drop its ops (a rebase removes what
   * the replica shows) and resolve its commits with the rejections it was predicted to get.
   */
  private retireOlder(b: LocalBatch): void {
    const idx = this.inflight.indexOf(b);
    if (idx <= 0) return;
    const older = this.inflight.slice(0, idx);
    let applied = false;
    for (const a of older) {
      for (const p of a.ops) {
        if (!p.dropped && !p.failing) applied = true;
        p.dropped = true;
      }
    }
    if (applied) this.rebase(null);
    const fixes: Op[] = [];
    for (const a of older) {
      this.stats.retired++;
      this.keys.forEach((id, prop, e) => {
        if (e.last !== a) return;
        this.keys.delete(id, prop);
        if (e.shadow !== undefined && this.doc.has(id) && !valueEq(this.doc.get(id, prop), e.shadow)) fixes.push({ k: OpKind.SET, id, props: [{ p: prop, v: e.shadow }] });
      });
      for (const p of a.ops) {
        const rec = p.commit;
        if (!rec) continue;
        if (p.failing) rec.rejected.push({ index: p.commitIndex, reason: p.failing as RejectReason });
        if (--rec.remaining === 0) resolveCommit(rec);
      }
    }
    if (fixes.length) this.doc.apply(fixes, { origin: 'sequenced', client: this.link.clientId });
    this.inflight.splice(0, idx);
  }

  /** True when a pending op outside `b` holds a structural revert (captured over the current local values). */
  private hasPendingReverts(b: LocalBatch): boolean {
    for (const x of this.allBatches()) {
      if (x === b) continue;
      for (const p of x.ops) if (!p.dropped && !p.failing && p.revert) return true;
    }
    return false;
  }

  /** Rolls back and settles every pending op (role downgraded to viewer). */
  private abandonAll(reason: RejectReason): void {
    for (const b of this.allBatches()) for (const p of b.ops) p.dropped = true;
    this.rebase(null);
    this.writeShadows();
    this.keys.clear();
    for (const b of this.allBatches()) {
      for (const p of b.ops) {
        const rec = p.commit;
        if (!rec) continue;
        rec.rejected.push({ index: p.commitIndex, reason });
        if (--rec.remaining === 0) resolveCommit(rec);
      }
    }
    this.inflight.length = 0;
    this.open = new LocalBatch();
    this.notifyFlushed();
  }

  private settleAllCommits(): void {
    for (const b of this.allBatches()) {
      for (const p of b.ops) {
        if (p.commit) resolveCommit(p.commit);
      }
    }
  }

  private notifyFlushed(): void {
    if (!this.flushWaiters.length) return;
    const lowest = this.inflight.length ? this.inflight[0].clientSeq : this.open.ops.length ? Number.MAX_SAFE_INTEGER : Infinity;
    for (let i = this.flushWaiters.length - 1; i >= 0; i--) {
      const w = this.flushWaiters[i];
      if (w.upTo < lowest && (w.upTo !== Number.MAX_SAFE_INTEGER || this.pendingCount === 0)) {
        this.flushWaiters.splice(i, 1);
        w.resolve();
      }
    }
  }

  // ---------------------------------------------------------------- reload

  /** Reloads the page from a fresh snapshot and re-applies pending edits on it (sync.md). */
  private resync(): void {
    if (this.resyncing || this.closed) return;
    if (!this.reloader) {
      this.fail('resync_unavailable');
      return;
    }
    this.resyncing = true;
    this.awaitingSubscribe = true;
    this.live = false;
    this.stats.reloads++;
    this.setState('loading');
    const attempt = (delay: number) => {
      this.reloader!().then(
        (fresh) => {
          if (this.closed) return;
          this.rebaseOnto(fresh);
          this.resyncing = false;
          this.link.resubscribe();
        },
        () => {
          if (this.closed) return;
          this.retryTimer = this.timers.setTimeout(() => {
            this.retryTimer = null;
            attempt(Math.min(delay * 2, 30_000));
          }, delay);
        },
      );
    };
    attempt(RETRY_DEFAULT_MS);
  }

  private rebaseOnto(fresh: DocCore): void {
    this.keys.forEach((id, prop, e) => {
      const cur = fresh.get(id, prop);
      if (cur === undefined) return; // created by our own pending ops
      e.shadow = cur;
      e.shadowSeq = fresh.seq;
    });
    for (const b of this.allBatches()) for (const p of b.ops) p.revert = null;
    for (const b of this.inflight) b.skipped = true;
    this.doc = fresh;
    this.lastSeq = this.baseSeq = fresh.seq;
    this.reapplyPending();
    for (const cb of this.reloadCbs) cb(fresh);
  }

  private fail(reason: string): void {
    if (this.closed) return;
    this.closeReason = reason;
    this.close();
  }

  // ---------------------------------------------------------------- helpers

  private allBatches(): LocalBatch[] {
    return this.open.ops.length ? [...this.inflight, this.open] : this.inflight;
  }

  private setSeq(seq: Seq): void {
    this.lastSeq = seq;
    this.doc.seq = seq;
  }

  private setState(s: SessionState): void {
    if (s === this._state) return;
    this._state = s;
    this.emitState();
  }

  private emitState(): void {
    for (const cb of this.stateCbs) cb(this._state);
  }

  private emitPeers(): void {
    for (const cb of this.peersCbs) cb();
  }

  private emitRemote(seq: Seq, client: number): void {
    if (!this.remoteCbs.size) return;
    const info: RemoteApplyInfo = { seq, client, changes: null };
    for (const cb of this.remoteCbs) cb(info);
  }

  private liveIdsOf(ops: readonly Op[]): NodeId[] {
    const ids = new Set<NodeId>();
    for (const op of ops) {
      if (op.k === OpKind.SET || op.k === OpKind.CREATE) ids.add(op.id);
      else if (isBulkGeometry(op)) for (let i = 0; i < op.ids.length; i++) ids.add(op.ids[i]);
      else if (op.k === OpKind.CREATE_BULK || op.k === OpKind.RESTORE) {
        try {
          for (const id of blockRoots(op.block)) ids.add(id);
        } catch {
          // a malformed block was rejected by apply; nothing to select
        }
      }
    }
    return [...ids].filter((id) => this.doc.has(id));
  }

  private unionBounds(ids: readonly NodeId[]): Rect {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const id of ids) {
      const b = this.doc.bounds(id, 'page');
      if (!b) continue;
      if (b.x < x0) x0 = b.x;
      if (b.y < y0) y0 = b.y;
      if (b.x + b.w > x1) x1 = b.x + b.w;
      if (b.y + b.h > y1) y1 = b.y + b.h;
    }
    return x0 === Infinity ? { x: 0, y: 0, w: 0, h: 0 } : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
}

// ---------------------------------------------------------------- gestures

const LIVE_BLOB_MS = 100; // LIVE_BLOB_HZ = 10

/**
 * A continuous edit: updates apply locally at once; queued SETs coalesce to the latest value per
 * (node, prop) until the next flush; blob props (path points) are sent at most LIVE_BLOB_HZ; `end`
 * makes one undo step from the state before the first update.
 */
class SessionGesture implements Gesture {
  private readonly s: ReplicaSession;
  private readonly inverses: Op[][] = [];
  private done = false;
  /** Latest unsent SET per node in the open batch, with the barrier it was queued under. */
  private readonly lastSet = new Map<NodeId, { p: PendingOp; batch: LocalBatch; barrier: number }>();
  /** Blob writes (path points) applied locally but not queued yet, with the values they replaced. */
  private held: SetOp | null = null;
  private heldTimer: unknown = null;
  private heldInverseCaptured = false;
  private heldInverse: Op[] = [];

  constructor(s: ReplicaSession) {
    this.s = s;
  }

  update(ops: readonly Op[]): void {
    if (this.done) return;
    // blob props are applied now but held back for the wire
    const now: Op[] = [];
    const blobs: SetOp[] = [];
    for (const op of ops) {
      if (op.k === OpKind.SET && op.props.some((pv) => pv.v instanceof Float32Array || pv.v instanceof Uint8Array)) blobs.push(op);
      else now.push(op);
    }
    if (now.length) this.inverses.push(this.s.commitInternal(now, true, this).undo);
    if (blobs.length) this.applyHeld(blobs);
  }

  end(label: string): void {
    if (this.done) return;
    this.releaseHeld();
    this.done = true;
    const applyOrder: Op[] = [];
    for (let i = this.inverses.length - 1; i >= 0; i--) for (const op of this.inverses[i]) applyOrder.push(op);
    const inverse = compactInverse(applyOrder);
    if (inverse.length) this.s.pushUndo(label, inverse);
  }

  cancel(): void {
    if (this.done) return;
    this.releaseHeld();
    this.done = true;
    const applyOrder: Op[] = [];
    for (let i = this.inverses.length - 1; i >= 0; i--) for (const op of this.inverses[i]) applyOrder.push(op);
    const inverse = compactInverse(applyOrder);
    if (inverse.length) this.s.commitInternal(inverse, false, null);
  }

  /** @internal Merges a SET into the latest unsent SET of the same node when no structural op came between. */
  coalesce(op: SetOp, open: LocalBatch): boolean {
    const prev = this.lastSet.get(op.id);
    if (!prev || prev.batch !== open || prev.p.batch !== open || prev.barrier !== open.barrier) return false;
    const props = prev.p.op.k === OpKind.SET ? prev.p.op.props : null;
    if (!props) return false;
    for (const pv of op.props) {
      const i = props.findIndex((x) => x.p === pv.p);
      if (i >= 0) props[i] = pv;
      else props.push(pv);
    }
    return true;
  }

  /** @internal */
  remember(op: SetOp, p: PendingOp, open: LocalBatch): void {
    // the queued op object is owned by the session from here on (coalescing mutates its props)
    p.op = { k: OpKind.SET, id: op.id, props: op.props.slice() };
    this.lastSet.set(op.id, { p, batch: open, barrier: open.barrier });
  }

  private applyHeld(blobs: SetOp[]): void {
    // apply locally without queueing: one local commit per update would flood the wire
    for (const op of blobs) {
      if (!this.held || this.held.id !== op.id) {
        this.releaseHeld();
        this.held = { k: OpKind.SET, id: op.id, props: [] };
        this.heldInverseCaptured = false;
      }
      for (const pv of op.props) {
        const i = this.held.props.findIndex((x) => x.p === pv.p);
        if (i >= 0) this.held.props[i] = pv;
        else this.held.props.push(pv);
      }
    }
    // show the newest state locally right away; the wire gets it at most every LIVE_BLOB_MS
    const doc = this.s.doc;
    if (!this.heldInverseCaptured && this.held) {
      const prev: { p: number; v: Value }[] = [];
      for (const pv of this.held.props) {
        const v = doc.get(this.held.id, pv.p);
        if (v !== undefined) prev.push({ p: pv.p, v });
      }
      this.heldInverse = prev.length ? [{ k: OpKind.SET, id: this.held.id, props: prev }] : [];
      this.heldInverseCaptured = true;
    }
    if (this.held) this.s.applyUnqueued([this.held]);
    if (this.heldTimer === null) {
      this.heldTimer = this.s.clock.setTimeout(() => {
        this.heldTimer = null;
        this.releaseHeld();
      }, LIVE_BLOB_MS);
    }
  }

  /** Queues the held blob write (one SET with the latest values) through the normal commit path. */
  private releaseHeld(): void {
    if (this.heldTimer !== null) {
      this.s.clock.clearTimeout(this.heldTimer);
      this.heldTimer = null;
    }
    const held = this.held;
    if (!held || held.props.length === 0) return;
    this.held = { k: OpKind.SET, id: held.id, props: [] };
    // restore the pre-gesture value first so the commit captures the right shadow and inverse
    if (this.heldInverse.length) this.s.applyUnqueued(this.heldInverse);
    const res = this.s.commitInternal([held], true, this);
    this.inverses.push(res.undo);
    this.heldInverse = [];
    this.heldInverseCaptured = false;
  }
}
