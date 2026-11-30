// Presence (ADR 0007, sync.md): outgoing updates are merged and sent at most once per PRESENCE_TICK_MS
// (leading edge, then trailing), selection only when it changes. Incoming PRESENCE_BATCH frames update a
// small peers map (bounded by MAX_RELAYED_CURSORS + joined peers), never per node.

import { PEER_COLORS, PRESENCE_TICK_MS, PRESENCE_VIEW_MARGIN, type PeerInfo, type PeerState, type PresenceUpdate, type Rect, type SelectionPresence } from '@linorahq/shared';
import type { Timers } from './env.ts';

function sameSelection(a: SelectionPresence | undefined, b: SelectionPresence | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.mode !== b.mode) return false;
  if (a.mode === 'ids' && b.mode === 'ids') {
    if (a.ids.length !== b.ids.length) return false;
    for (let i = 0; i < a.ids.length; i++) if (a.ids[i] !== b.ids[i]) return false;
    return true;
  }
  if (a.mode === 'bounds' && b.mode === 'bounds') {
    return a.count === b.count && a.bounds.x === b.bounds.x && a.bounds.y === b.bounds.y && a.bounds.w === b.bounds.w && a.bounds.h === b.bounds.h;
  }
  return false;
}

/** Merges presence updates and sends them at most once per tick while enabled. */
export class PresenceThrottle {
  private readonly send: (p: PresenceUpdate) => void;
  private readonly timers: Timers;
  private readonly tickMs: number;
  /** Fields changed since the last send. */
  private pending: PresenceUpdate | null = null;
  /** Everything sent so far, merged (re-sent after a reconnect so peers see us again). */
  private readonly state: PresenceUpdate = {};
  private lastSent = -Infinity;
  private timer: unknown = null;
  private enabled = false;
  /** Number of frames sent (tests assert the rate). */
  sent = 0;

  constructor(send: (p: PresenceUpdate) => void, timers: Timers, tickMs = PRESENCE_TICK_MS) {
    this.send = send;
    this.timers = timers;
    this.tickMs = tickMs;
  }

  set(p: PresenceUpdate): void {
    const out: PresenceUpdate = this.pending ?? {};
    let changed = false;
    if (p.cursor !== undefined) {
      out.cursor = p.cursor;
      changed = true;
    }
    if (p.selection !== undefined && !sameSelection(p.selection, this.pending?.selection ?? this.state.selection)) {
      out.selection = p.selection;
      changed = true;
    }
    if (p.viewport !== undefined) {
      out.viewport = p.viewport;
      changed = true;
    }
    if (p.drag !== undefined) {
      out.drag = p.drag;
      changed = true;
    }
    if (p.tool !== undefined && p.tool !== (this.pending?.tool ?? this.state.tool)) {
      out.tool = p.tool;
      changed = true;
    }
    // follow (ADR 0203) is for the server only; send it when it changes, like tool
    if (p.follow !== undefined && p.follow !== (this.pending && 'follow' in this.pending ? this.pending.follow : (this.state.follow ?? null))) {
      out.follow = p.follow;
      changed = true;
    }
    if (!changed) return;
    this.pending = out;
    this.schedule();
  }

  /** Enable on `subscribed`; disable on disconnect. Re-enabling re-sends the full state. */
  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    if (!on) {
      this.cancelTimer();
      return;
    }
    const full: PresenceUpdate = { ...this.state, ...(this.pending ?? {}) };
    if (full.drag === null) delete full.drag;
    // a new connection starts unfollowed on the server
    if (full.follow === null) delete full.follow;
    if (Object.keys(full).length) {
      this.pending = full;
      this.schedule();
    }
  }

  dispose(): void {
    this.cancelTimer();
    this.enabled = false;
    this.pending = null;
  }

  private schedule(): void {
    if (!this.enabled || this.timer !== null) return;
    const wait = this.lastSent + this.tickMs - this.timers.now();
    if (wait <= 0) this.flush();
    else this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
  }

  private flush(): void {
    const p = this.pending;
    if (!p || !this.enabled) return;
    this.pending = null;
    Object.assign(this.state, p);
    this.lastSent = this.timers.now();
    this.sent++;
    this.send(p);
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      this.timers.clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/** Fallback identity for a client seen in presence before its peer_joined (large rooms cap the peer list). */
function unknownPeer(clientId: number): PeerInfo {
  return { clientId, userId: '', name: 'Guest', color: PEER_COLORS[clientId % PEER_COLORS.length], kind: 'human' };
}

function freshState(info: PeerInfo): PeerState {
  return { ...info, cursor: null, selection: { mode: 'ids', ids: [] }, viewport: null, drag: null, tool: 0 };
}

/**
 * The peers of one room, keyed by clientId (this client excluded). Interest management (ADR 0203): the
 * server stops relaying a peer's cursor once it leaves this client's viewport (plus PRESENCE_VIEW_MARGIN
 * on each side) after one last update outside it, so a cursor received outside, or left outside by a
 * pan, is stored as hidden; it comes back with the full state the server sends when it enters the view.
 * The followed peer is always shown.
 */
export class PeerMap {
  readonly peers = new Map<number, PeerState>();
  /** Present peers not listed (shown as "+N"). */
  others = 0;
  self = -1;
  /** This client's last viewport (page space); null until it sent one (the server relays every cursor then). */
  private view: Rect | null = null;
  /** clientId this client follows, or null. */
  private follow: number | null = null;

  /** Records this client's own presence (viewport, follow); returns true when a visible cursor got hidden. */
  setLocal(p: PresenceUpdate): boolean {
    if (p.follow !== undefined) this.follow = p.follow;
    if (p.viewport === undefined) return false;
    this.view = p.viewport;
    let changed = false;
    for (const s of this.peers.values()) {
      if (s.cursor && !this.inView(s.clientId, s.cursor)) {
        s.cursor = null;
        changed = true;
      }
    }
    return changed;
  }

  private inView(client: number, c: { x: number; y: number }): boolean {
    const v = this.view;
    if (v === null || client === this.follow) return true;
    const mx = v.w * PRESENCE_VIEW_MARGIN;
    const my = v.h * PRESENCE_VIEW_MARGIN;
    return c.x >= v.x - mx && c.x <= v.x + v.w + mx && c.y >= v.y - my && c.y <= v.y + v.h + my;
  }

  reset(infos: readonly PeerInfo[], others: number): void {
    this.peers.clear();
    for (const info of infos) if (info.clientId !== this.self) this.peers.set(info.clientId, freshState(info));
    this.others = others;
  }

  join(info: PeerInfo): void {
    if (info.clientId === this.self) return;
    const cur = this.peers.get(info.clientId);
    this.peers.set(info.clientId, cur ? { ...cur, ...info } : freshState(info));
  }

  leave(clientId: number): boolean {
    return this.peers.delete(clientId);
  }

  /** Applies one PRESENCE_BATCH; returns true when anything visible changed. */
  applyBatch(others: number, entries: readonly { client: number; presence: PresenceUpdate }[]): boolean {
    let changed = others !== this.others;
    this.others = others;
    for (const { client, presence: p } of entries) {
      if (client === this.self) continue;
      let s = this.peers.get(client);
      if (!s) {
        s = freshState(unknownPeer(client));
        this.peers.set(client, s);
      }
      if (p.cursor !== undefined) s.cursor = p.cursor && this.inView(client, p.cursor) ? p.cursor : null;
      if (p.selection !== undefined) s.selection = p.selection;
      if (p.viewport !== undefined) s.viewport = p.viewport;
      if (p.drag !== undefined) s.drag = p.drag;
      if (p.tool !== undefined) s.tool = p.tool;
      changed = true;
    }
    return changed;
  }

  clear(): void {
    this.peers.clear();
    this.others = 0;
  }
}
