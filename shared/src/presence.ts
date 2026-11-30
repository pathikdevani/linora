// Presence: ephemeral per-peer state relayed by the server, never persisted.
// See docs/decisions/0007-wire-format-binary.md (throttling) and docs/architecture/sync.md.

import type { NodeId, UserId } from './ids.ts';

export type PeerKind = 'human' | 'agent';

export interface PeerInfo {
  clientId: number;
  userId: UserId;
  name: string;
  /** "#RRGGBB", assigned by the server per file connection. */
  color: string;
  kind: PeerKind;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Same shape as the engine's Affine: p' = a + (p - a) * s + t (page coordinates). */
export interface Affine {
  ax: number;
  ay: number;
  sx: number;
  sy: number;
  tx: number;
  ty: number;
}

export type SelectionPresence =
  | { mode: 'ids'; ids: NodeId[] }
  /** Selections larger than SELECTION_MAX_IDS send only their count and bounds. */
  | { mode: 'bounds'; count: number; bounds: Rect };

/**
 * A presence update. Every field is optional: absent = unchanged since the last update from
 * this peer. `cursor: null` = pointer left the canvas. `drag` is the live transform preview of the
 * peer's selection (receivers draw it on the GPU like the local drag preview); null = no drag.
 */
export interface PresenceUpdate {
  cursor?: { x: number; y: number } | null;
  selection?: SelectionPresence;
  viewport?: Rect;
  drag?: Affine | null;
  /** Tool id string index into PRESENCE_TOOLS. */
  tool?: number;
  /**
   * clientId of the peer whose viewport this client's camera follows; null = stop following.
   * Server-side only (interest management: followers get the followee's cursor and viewport every
   * tick, wherever it is). Never relayed to peers.
   */
  follow?: number | null;
}

export interface PeerState extends PeerInfo {
  cursor: { x: number; y: number } | null;
  selection: SelectionPresence;
  viewport: Rect | null;
  drag: Affine | null;
  tool: number;
}

export const PRESENCE_TOOLS = ['move', 'hand', 'rect', 'ellipse', 'line', 'arrow', 'triangle', 'star', 'pencil', 'text', 'frame', 'agent'] as const;

/** Clients send at most this many presence updates per second (cursor + drag), coalescing in between. Equals 1000 / PRESENCE_TICK_MS (ADR 0007). */
export const PRESENCE_MAX_HZ = 20;
/** Server drops presence from a client that exceeds this rate. */
export const PRESENCE_HARD_HZ = 60;
export const SELECTION_MAX_IDS = 1000;
/** Peer colors handed out round-robin per file. */
export const PEER_COLORS = ['#F24822', '#0D99FF', '#14AE5C', '#9747FF', '#FF7262', '#FFC700', '#1ABCFE', '#E4A951', '#5551FF', '#0ACF83'] as const;
