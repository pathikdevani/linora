// In-process sessions without a server (sync.md):
// - createLocalSession(doc): offline single-user session. The doc is canonical, every batch is accepted
//   at once, nothing is copied (offline demo mode, tests, early editor work).
// - LocalHub: an in-process sequencer for several sessions on one page (two-session editor tests, demos).
//   It validates each batch against its canonical doc with the shared rules (the same verdicts the
//   realtime tier's ScanBatch + StructIndex give), sequences, ACKs the author, broadcasts the accepted ops
//   (re-decoded from the wire bytes, so replicas never share op objects) and relays presence per tick.

import {
  ByteReader,
  ByteWriter,
  PRESENCE_TICK_MS,
  PEER_COLORS,
  readOp,
  writeOp,
  type DocCore,
  type DocFactory,
  type FileId,
  type Op,
  type PageId,
  type PeerInfo,
  type PresenceUpdate,
  type Rejection,
  type RejectReason,
  type Role,
} from '@linorahq/shared';
import { realTimers, type Timers } from './env.ts';
import { PresenceThrottle } from './presence.ts';
import { ReplicaSession, type RoomLink, type RoomSink } from './session.ts';

export interface LocalSessionOptions {
  clientId?: number;
  role?: Role;
  fileId?: FileId;
  timers?: Timers;
}

/** Offline session over `doc` (canonical): commits are acknowledged at once, there are no peers. */
export function createLocalSession(doc: DocCore, opts: LocalSessionOptions = {}): ReplicaSession {
  const timers = opts.timers ?? realTimers;
  const clientId = opts.clientId ?? 1;
  const role = opts.role ?? 'owner';
  let clientSeq = 0;
  let counter = 0;
  let closed = false;
  return new ReplicaSession({
    fileId: opts.fileId ?? 'local',
    pageId: doc.pageId,
    doc,
    timers,
    link: (sink: RoomSink): RoomLink => {
      timers.setTimeout(() => {
        if (closed) return;
        sink.onSubscribed([], 0);
        sink.onSynced(doc.seq);
      }, 0);
      return {
        clientId,
        role,
        room: 1,
        nextClientSeq: () => ++clientSeq,
        nextCounter: () => ++counter,
        sendOps: (cs) => {
          timers.setTimeout(() => {
            if (!closed) sink.onAck(cs, doc.seq + 1, []);
          }, 0);
        },
        setPresence: () => {},
        resubscribe: () => {},
        close: () => {
          closed = true;
        },
      };
    },
  });
}

export interface LocalHubOptions {
  /** Creates the canonical doc and decodes replicas from its snapshot. */
  docs: DocFactory;
  pageId: PageId;
  fileId?: FileId;
  /** Start from this snapshot instead of an empty page. */
  snapshot?: Uint8Array;
  timers?: Timers;
  /** One-way delivery delay for every frame (FIFO per receiver). */
  latencyMs?: number;
}

interface HubMember {
  info: PeerInfo;
  sink: RoomSink;
  role: Role;
  /** Highest clientSeq processed (dedupe). */
  lastClientSeq: number;
  presence: PresenceUpdate;
  dirty: boolean;
  open: boolean;
}

/** In-process sequencer for several sessions on one page. */
export class LocalHub {
  readonly fileId: FileId;
  readonly pageId: PageId;
  readonly canonical: DocCore;
  private readonly docs: DocFactory;
  private readonly timers: Timers;
  private readonly latency: number;
  private readonly members = new Map<number, HubMember>();
  private nextClient = 1;
  private tick: unknown = null;

  constructor(opts: LocalHubOptions) {
    this.docs = opts.docs;
    this.pageId = opts.pageId;
    this.fileId = opts.fileId ?? 'local';
    this.timers = opts.timers ?? realTimers;
    this.latency = opts.latencyMs ?? 0;
    this.canonical = opts.snapshot ? opts.docs.decodeSnapshot(opts.pageId, opts.snapshot) : opts.docs.create(opts.pageId);
  }

  get seq(): number {
    return this.canonical.seq;
  }

  /** A new session with its own replica, decoded from the canonical snapshot. */
  join(opts: { name?: string; role?: Role; kind?: 'human' | 'agent'; maxMessageBytes?: number } = {}): ReplicaSession {
    const clientId = this.nextClient++;
    const doc = this.docs.decodeSnapshot(this.pageId, this.canonical.encodeSnapshot());
    doc.seq = this.canonical.seq;
    const role = opts.role ?? 'editor';
    const info: PeerInfo = { clientId, userId: `local-${clientId}`, name: opts.name ?? `User ${clientId}`, color: PEER_COLORS[(clientId - 1) % PEER_COLORS.length], kind: opts.kind ?? 'human' };
    let clientSeq = 0;
    let counter = 0;
    return new ReplicaSession({
      fileId: this.fileId,
      pageId: this.pageId,
      doc,
      timers: this.timers,
      maxMessageBytes: opts.maxMessageBytes,
      reload: async () => {
        const fresh = this.docs.decodeSnapshot(this.pageId, this.canonical.encodeSnapshot());
        fresh.seq = this.canonical.seq;
        return fresh;
      },
      link: (sink) => {
        const m: HubMember = { info, sink, role, lastClientSeq: 0, presence: {}, dirty: false, open: true };
        this.members.set(clientId, m);
        const throttle = new PresenceThrottle((p) => this.onPresence(m, p), this.timers);
        this.deliver(m, () => {
          sink.onSubscribed(this.peerInfos(clientId), 0);
          sink.onSynced(this.canonical.seq);
          throttle.setEnabled(true);
        });
        for (const other of this.members.values()) if (other !== m) this.deliver(other, () => other.sink.onPeerJoined(info));
        return {
          clientId,
          role,
          room: 1,
          nextClientSeq: () => ++clientSeq,
          nextCounter: () => ++counter,
          sendOps: (cs, count, bytes) => {
            const copy = bytes.slice();
            this.later(() => this.onOps(m, cs, count, copy));
          },
          setPresence: (p) => throttle.set(p),
          resubscribe: () => {
            this.deliver(m, () => {
              sink.onSubscribed(this.peerInfos(clientId), 0);
              sink.onSynced(this.canonical.seq);
            });
          },
          close: () => {
            throttle.dispose();
            m.open = false;
            this.members.delete(clientId);
            for (const other of this.members.values()) this.deliver(other, () => other.sink.onPeerLeft(clientId));
          },
        };
      },
    });
  }

  private peerInfos(except: number): PeerInfo[] {
    const out: PeerInfo[] = [];
    for (const [id, m] of this.members) if (id !== except) out.push(m.info);
    return out;
  }

  private onOps(m: HubMember, clientSeq: number, count: number, bytes: Uint8Array): void {
    if (!m.open || clientSeq <= m.lastClientSeq) return;
    m.lastClientSeq = clientSeq;
    const r = new ByteReader(bytes);
    const ops: Op[] = new Array(count);
    for (let i = 0; i < count; i++) ops[i] = readOp(r);
    let rejected: Rejection[];
    if (m.role === 'viewer') rejected = ops.map((_op, index) => ({ index, reason: 8 as RejectReason }));
    else rejected = this.canonical.apply(ops, { origin: 'local', client: m.info.clientId }).rejected;
    const accepted = rejected.length ? ops.filter((_op, i) => !rejected.some((x) => x.index === i)) : ops;
    let seq = 0;
    if (accepted.length) {
      seq = this.canonical.seq + 1;
      this.canonical.seq = seq;
    }
    this.deliver(m, () => m.sink.onAck(clientSeq, seq, rejected));
    if (!accepted.length) return;
    const w = new ByteWriter(bytes.length + 16);
    for (const op of accepted) writeOp(w, op);
    const wire = w.finish();
    for (const other of this.members.values()) {
      if (other === m) continue;
      const rr = new ByteReader(wire);
      const copy: Op[] = new Array(accepted.length);
      for (let i = 0; i < accepted.length; i++) copy[i] = readOp(rr);
      this.deliver(other, () => other.sink.onBroadcast(seq, m.info.clientId, copy));
    }
  }

  private onPresence(m: HubMember, p: PresenceUpdate): void {
    m.presence = { ...m.presence, ...p };
    m.dirty = true;
    if (this.tick === null) {
      this.tick = this.timers.setTimeout(() => {
        this.tick = null;
        this.relayPresence();
      }, PRESENCE_TICK_MS);
    }
  }

  private relayPresence(): void {
    const entries: { client: number; presence: PresenceUpdate }[] = [];
    for (const m of this.members.values()) {
      if (!m.dirty) continue;
      m.dirty = false;
      entries.push({ client: m.info.clientId, presence: m.presence });
      // after relaying, a hidden cursor / ended drag is the steady state
      m.presence = {};
    }
    if (!entries.length) return;
    for (const other of this.members.values()) {
      const mine = entries.filter((e) => e.client !== other.info.clientId);
      if (mine.length) this.deliver(other, () => other.sink.onPresence(0, mine));
    }
  }

  private deliver(m: HubMember, fn: () => void): void {
    this.later(() => {
      if (m.open) fn();
    });
  }

  private later(fn: () => void): void {
    this.timers.setTimeout(fn, this.latency);
  }
}
