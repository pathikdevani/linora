// @linorahq/sync-client: realtime connection (DOM-free) and page replica sessions, undo stacks, presence.
// Owner: WP-D. Design: docs/architecture/sync.md. Allowed imports: shared, doc (ADR 0002).

export { ReplicaSession, type RoomLink, type RoomSink, type ReplicaSessionOptions, type SessionStats } from './session.ts';
export {
  RealtimeConnection,
  PING_INTERVAL_MS,
  type ConnectionState,
  type FileEventName,
  type RealtimeConnectionOptions,
  type RealtimeToken,
  type RoomChannel,
  type RoomChannelEvents,
} from './connection.ts';
export { RemoteSyncClient, createSyncClient, HttpStatusError, type RemoteSyncClientOptions } from './client.ts';
export { createLocalSession, LocalHub, type LocalHubOptions, type LocalSessionOptions } from './local.ts';
export { UndoStack, UNDO_LIMIT, compactInverse, type UndoEntry } from './undo.ts';
export { PendingKeys, type KeyEntry } from './pending.ts';
export { PresenceThrottle, PeerMap } from './presence.ts';
export { realTimers, type Timers, type SocketLike, type SocketFactory, type FetchLike } from './env.ts';
