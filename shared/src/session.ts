// Contract between the sync client (packages/sync-client, DOM-free) and its users: the editor
// (packages/editor) and the MCP peer (apps/mcp). See docs/architecture/sync.md.
//
// A session owns one page replica: the DocCore, the optimistic pending queue (pending keys +
// shadow values), the undo/redo stacks of THIS client's transactions, and presence.

import type { DocCore, ChangeSet } from './doc-api.ts';
import type { FileId, NodeId, PageId, Seq } from './ids.ts';
import type { Op, Rejection } from './ops.ts';
import type { PeerState, PresenceUpdate } from './presence.ts';
import type { Role } from './roles.ts';

export type SessionState = 'connecting' | 'loading' | 'syncing' | 'live' | 'offline' | 'closed';

export interface CommitOptions {
  /** Undo label ("Move", "Fill"); undoable defaults to true. */
  label?: string;
  undoable?: boolean;
}

export interface CommitResult {
  /** Ops refused by the local doc (never sent). */
  rejected: Rejection[];
  /** Resolves on the server ACK with the server's verdicts (rejected ops were already rolled back locally). */
  acked: Promise<{ seq: Seq; rejected: Rejection[] }>;
}

/**
 * A continuous edit (draw, resize-by-panel-drag, color picker drag, pencil stroke). Updates are
 * applied locally at once and sent coalesced (latest value per node+prop, once per frame); the
 * inverse is captured from the state before the first update, so `end` makes one undo step.
 */
export interface Gesture {
  update(ops: readonly Op[]): void;
  end(label: string): void;
  /** Reverts to the pre-gesture state (also on the server). */
  cancel(): void;
}

export interface UndoResult {
  label: string;
  /** Live ids the undone/redone transaction touched (for selection). */
  ids: NodeId[];
}

export interface RemoteApplyInfo {
  seq: Seq;
  client: number;
  /** What changed in the doc (same data the engine drains). */
  changes: ChangeSet | null;
}

export interface DocSession {
  readonly fileId: FileId;
  readonly pageId: PageId;
  readonly doc: DocCore;
  readonly clientId: number;
  readonly role: Role;
  readonly state: SessionState;

  /** Fresh id in this client's id space (requests a new clientId transparently when exhausted). */
  newId(): NodeId;
  /** Optimistic local apply + queue for sending. Undoable unless opts.undoable === false. */
  commit(ops: readonly Op[], opts?: CommitOptions): CommitResult;
  beginGesture(): Gesture;
  /** Undo/redo only this client's own transactions; ops on nodes others deleted are dropped. */
  undo(): UndoResult | null;
  redo(): UndoResult | null;
  readonly canUndo: boolean;
  readonly canRedo: boolean;

  /** Coalesced and throttled to PRESENCE_MAX_HZ internally. */
  setPresence(p: PresenceUpdate): void;
  peers(): ReadonlyMap<number, PeerState>;

  onRemote(cb: (info: RemoteApplyInfo) => void): () => void;
  onPeers(cb: () => void): () => void;
  onState(cb: (s: SessionState) => void): () => void;
  /**
   * The page was reloaded from a fresh snapshot (snapshot_stale, seq gap, verdict mismatch): `doc` is a new
   * DocCore with this client's pending edits re-applied. Rebuild anything derived from the old one.
   */
  onReload(cb: (doc: DocCore) => void): () => void;

  /** Resolves when every batch sent so far is acked (durable). MCP tools await this. */
  flush(): Promise<void>;
  close(): void;
}

/** Opens sessions for pages of one file over one WebSocket. */
export interface SyncClient {
  readonly fileId: FileId;
  readonly clientId: number;
  readonly role: Role;
  openPage(pageId: PageId): Promise<DocSession>;
  onFileEvent(cb: (event: 'pages_changed' | 'file_renamed' | 'file_deleted' | 'role_changed' | 'access_revoked') => void): () => void;
  close(): void;
}

export interface SyncClientOptions {
  /** API origin, e.g. "https://app.example.com". */
  baseUrl: string;
  fileId: FileId;
  /**
   * Returns a realtime token + WS URL (POST /v1/realtime/token, authenticated by the session cookie
   * or a PAT). Called on connect and before expiry; the same token is reused across reconnects
   * while valid, so reconnect storms do not hit the API or the database.
   */
  getRealtimeToken: () => Promise<{ token: string; url: string; expiresAt: string }>;
  client: { name: string; kind: 'human' | 'agent'; version: string };
}

/** What apps/web needs from packages/editor (keeps the shell and the editor decoupled). */
export interface EditorHandle {
  /** Swap the page shown (page switch); the previous session is not closed by the editor. */
  setSession(session: DocSession): void;
  /** Current camera: page-space point at the viewport centre and zoom (screen px per page unit). */
  getViewport(): EditorViewport;
  /** Move the camera (e.g. restore per-page position on page switch, follow a peer). */
  setViewport(v: EditorViewport): void;
  destroy(): void;
}

export interface EditorViewport {
  cx: number;
  cy: number;
  zoom: number;
}

export type MountEditor = (opts: { stage: HTMLElementLike; session: DocSession }) => EditorHandle;

/** Structural stand-in for HTMLElement so shared/ needs no DOM typings. */
export interface HTMLElementLike {
  appendChild(child: unknown): unknown;
}
