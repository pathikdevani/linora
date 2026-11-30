// Realtime WebSocket protocol (part of the public API, docs/architecture/api.md).
// ADRs: 0019 (authoritative sequencer + structural index), 0020 (realtime tier), 0007 (wire format).
//
// Connection: wss://<host>/v1/realtime?file=<fileId>, with the short-lived signed realtime token
// in the `Sec-WebSocket-Protocol` header: "linora.v1, linora-rt.<token>" (POST /v1/realtime/token mints it).
// The gateway verifies the token in memory (no DB) before accepting the upgrade.
//
// Pipeline for every OPS batch (identical for HTTP POST .../ops, which the API service forwards
// over this protocol): authenticate (token) -> authorize (role in token) -> zero-copy decode +
// stateless validation (gateway) -> structural validation against the room's structural index,
// sequence, journal group commit (room owner) -> ACK with per-op verdicts to the author ->
// BROADCAST of the accepted ops (encoded once) to all other subscribers.
//
// - Text frames: rare JSON control messages (this file). Binary frames: codec.ts.
// - `room` is assigned by the server per page subscription and is the same for every subscriber of
//   that page, so one encoded buffer serves all of them.

import type { ClientSeq, FileId, PageId, Seq, UserId } from './ids.ts';
import type { Op, Rejection } from './ops.ts';
import type { PeerInfo, PresenceUpdate } from './presence.ts';
import type { Role } from './roles.ts';

export const PROTOCOL_VERSION = 3;
export const REALTIME_PATH = '/v1/realtime';
export const REALTIME_SUBPROTOCOL = 'linora.v1';
/** Prefix of the second subprotocol entry that carries the realtime token. */
export const REALTIME_TOKEN_PROTOCOL_PREFIX = 'linora-rt.';

// ---------------------------------------------------------------- binary message tags (first byte)

export const MsgTag = {
  // client -> server
  OPS: 0x01,
  PRESENCE: 0x02,
  PING: 0x03,
  // server -> client
  ACK: 0x81,
  BROADCAST: 0x82,
  PRESENCE_BATCH: 0x84,
  PONG: 0x85,
} as const;
export type MsgTag = (typeof MsgTag)[keyof typeof MsgTag];

export interface OpsMsg {
  tag: typeof MsgTag.OPS;
  room: number;
  /** Strictly increasing per clientId (across pages); dedupes resends after reconnect. */
  clientSeq: ClientSeq;
  ops: Op[];
}

export interface PresenceMsg {
  tag: typeof MsgTag.PRESENCE;
  room: number;
  presence: PresenceUpdate;
}

export interface PingMsg {
  tag: typeof MsgTag.PING;
  /** Client clock, echoed in PONG for RTT. */
  t: number;
}

/**
 * To the author, after the batch is durable. `rejected` lists ops the server refused (structural
 * or stateless reasons); the author rolls them back. `seq` = 0 when every op was rejected (nothing
 * was sequenced or journaled).
 */
export interface AckMsg {
  tag: typeof MsgTag.ACK;
  room: number;
  clientSeq: ClientSeq;
  seq: Seq;
  rejected: Rejection[];
}

/** To every other subscriber, after the batch is durable. Contains only accepted ops. */
export interface BroadcastMsg {
  tag: typeof MsgTag.BROADCAST;
  room: number;
  seq: Seq;
  /** Author clientId (attribution, "changed by others"). */
  client: number;
  ops: Op[];
}

/**
 * Presence of a room for one recipient, at most once per presence tick per socket (interest
 * management, ADR 0203). Never journaled. Per recipient r:
 * - r never gets its own entry (receivers still skip their own clientId as a guard).
 * - Motion fields (cursor, cursor hidden, drag) of peer p reach r only when r follows p, r has sent
 *   no viewport yet, or p's cursor is (or its last relayed cursor was) inside r's viewport grown by
 *   PRESENCE_VIEW_MARGIN on each side; at most MAX_VISIBLE_CURSORS motion entries per frame.
 * - selection, tool and drag end reach everyone in the room.
 * - viewport reaches followers every tick and everyone else at most every VIEWPORT_RELAY_MS
 *   (trailing edge, so the final value arrives).
 * - After r's viewport changes or r starts following p, r's next frame carries the full state of
 *   peers that came into view (and of the followee). Unchanged updates are not relayed.
 * - `follow` is never relayed. Large rooms relay at most MAX_RELAYED_CURSORS recently active peers;
 *   `others` counts the remaining present peers (shown as "+N").
 */
export interface PresenceBatchMsg {
  tag: typeof MsgTag.PRESENCE_BATCH;
  room: number;
  others: number;
  entries: { client: number; presence: PresenceUpdate }[];
}

export interface PongMsg {
  tag: typeof MsgTag.PONG;
  t: number;
}

export type BinaryMsg = OpsMsg | PresenceMsg | PingMsg | AckMsg | BroadcastMsg | PresenceBatchMsg | PongMsg;

// ---------------------------------------------------------------- JSON control messages

export interface ClientHello {
  type: 'hello';
  protocol: number;
  /** DOC_RULES_VERSION of the client's packages/doc build; mismatch = `version_mismatch` (reload). */
  rulesVersion: number;
  client: { name: string; kind: 'human' | 'agent'; version: string };
  /**
   * Signed clientId grant from an earlier `welcome` (reconnect): keeps the same id space so
   * unacked batches dedupe and their CREATE ids stay valid. Verified in memory, no DB.
   */
  clientGrant?: string;
}

export interface ClientSubscribe {
  type: 'subscribe';
  /** Client correlation id, echoed in `subscribed` / errors. */
  req: number;
  pageId: PageId;
  /**
   * Seq of the snapshot the client holds (GET .../snapshot) or of its last applied batch when
   * reconnecting. The server streams every batch after it, then `synced`.
   */
  sinceSeq: Seq;
  /** Lowest clientSeq this client still has unacked for this page (enables dedupe of resends). */
  pendingFromClientSeq?: ClientSeq;
  /**
   * 'live' (default): tail, broadcasts, presence, visible to peers. 'write': short-lived writer (API op
   * forwarding). No tail, no broadcasts or presence to this socket, invisible to peers; the server answers
   * subscribed + synced at once and then only ACKs or errors for its OPS. Same auth/validation/journal pipeline.
   */
  mode?: 'live' | 'write';
}

export interface ClientUnsubscribe {
  type: 'unsubscribe';
  room: number;
}

/** Ask for a fresh clientId when the 2^29 counter space is nearly exhausted. */
export interface ClientNeedClientId {
  type: 'need_client_id';
}

export type ClientControl = ClientHello | ClientSubscribe | ClientUnsubscribe | ClientNeedClientId;

export interface ServerWelcome {
  type: 'welcome';
  protocol: number;
  rulesVersion: number;
  fileId: FileId;
  clientId: number;
  /** Signed {fileId, userId, clientId, exp}; present it in `hello` when reconnecting. */
  clientGrant: string;
  user: { id: UserId; name: string };
  role: Role;
  color: string;
  serverTime: number;
}

export interface ServerSubscribed {
  type: 'subscribed';
  req: number;
  pageId: PageId;
  /** Server-assigned room number used in every binary message for this page. */
  room: number;
  /** Peers already on this page (presence follows in PRESENCE_BATCH). Capped; see `others`. */
  peers: PeerInfo[];
  others: number;
}

/** All batches up to `seq` have been streamed; the client is live. */
export interface ServerSynced {
  type: 'synced';
  room: number;
  seq: Seq;
}

export interface ServerPeerJoined {
  type: 'peer_joined';
  room: number;
  peer: PeerInfo;
}

export interface ServerPeerLeft {
  type: 'peer_left';
  room: number;
  clientId: number;
}

export interface ServerClientId {
  type: 'client_id';
  clientId: number;
  clientGrant: string;
}

/** File-level events for every connection on the file (pages panel, renames, deletion, access). */
export interface ServerFileEvent {
  type: 'file_event';
  fileId: FileId;
  event: 'pages_changed' | 'file_renamed' | 'file_deleted' | 'role_changed' | 'access_revoked';
}

export const ErrorCode = {
  UNAUTHORIZED: 'unauthorized',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not_found',
  /** sinceSeq is older than the retained journal: refetch the snapshot and resubscribe. */
  SNAPSHOT_STALE: 'snapshot_stale',
  /** sinceSeq is newer than the durable head (defensive; cannot happen with broadcast-after-commit). */
  SEQ_AHEAD: 'seq_ahead',
  /** Client's DOC_RULES_VERSION or PROTOCOL_VERSION differs from the server's: reload the app. */
  VERSION_MISMATCH: 'version_mismatch',
  /** Malformed frame (validation verdicts on ops come in ACK.rejected instead). */
  PROTOCOL: 'protocol_error',
  TOO_LARGE: 'too_large',
  RATE_LIMITED: 'rate_limited',
  /** Server is shedding load (DB slow, index budget full). Keep the batch pending; resend after retryAfterMs. */
  BUSY: 'busy',
  /** Server is draining (deploy). Reconnect after retryAfterMs (already jittered by the server). */
  GOING_AWAY: 'going_away',
  /** Send buffer exceeded the hard cap; reconnect and catch up. */
  SLOW_CONSUMER: 'slow_consumer',
  ROOM_FULL: 'room_full',
  /** Viewer tried to send ops. */
  READ_ONLY: 'read_only',
  INTERNAL: 'internal',
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ServerError {
  type: 'error';
  code: ErrorCode;
  message: string;
  room?: number;
  req?: number;
  clientSeq?: ClientSeq;
  retryAfterMs?: number;
  /** Fatal errors close the socket after sending. */
  fatal: boolean;
}

export type ServerControl =
  | ServerWelcome
  | ServerSubscribed
  | ServerSynced
  | ServerPeerJoined
  | ServerPeerLeft
  | ServerClientId
  | ServerFileEvent
  | ServerError;
