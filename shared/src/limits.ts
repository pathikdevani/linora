// Hard limits enforced by the server and respected by clients. Changing one is a protocol change
// (bump PROTOCOL_VERSION or add an ADR).

/** Max size of one binary WS message. Bigger batches are split by the sender. */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** Max ops in one OPS message (a CREATE_BULK counts as one op but is bounded by MAX_MESSAGE_BYTES). */
export const MAX_OPS_PER_BATCH = 50_000;
/** Max unacked batches a client may have in flight before it must wait (backpressure). */
export const MAX_INFLIGHT_BATCHES = 64;
export const MAX_NAME_BYTES = 1024;
export const MAX_TEXT_BYTES = 64 * 1024;
export const MAX_KEY_BYTES = 256;
export const MAX_PATH_POINTS = 65_536;
/** Absolute value bound for coordinates/sizes (f32 keeps ~0.06 px precision here). */
export const MAX_COORD = 1e6;
/** Nodes per page. 12M primitives is the engine cap today; nodes stay well below it. */
export const MAX_NODES_PER_PAGE = 8_000_000;
/** Pages per file. */
export const MAX_PAGES_PER_FILE = 500;
/** Client flushes queued local ops at most once per animation frame, and at least every: */
export const OPS_FLUSH_MAX_DELAY_MS = 50;
/** Live gesture updates of blob props (path points) are sent at most this often. */
export const LIVE_BLOB_HZ = 10;

// ---------------------------------------------------------------- realtime tier
// Capacity rationale: docs/decisions/0020-realtime-runtime-and-capacity.md

/** Room-owner journal group commit (one COPY/multi-row INSERT for all its rooms) at most this often. */
export const GROUP_COMMIT_MS = 10;
/** ...or as soon as this many bytes of accepted batches are waiting. */
export const GROUP_COMMIT_BYTES = 1024 * 1024;
/** Per room-owner cap on batches waiting for the DB; above it new batches get BUSY (backpressure). */
export const COMMIT_BACKLOG_BYTES = 64 * 1024 * 1024;
/** Presence fan-out tick (clients send at most once per tick; server coalesces per room). */
export const PRESENCE_TICK_MS = 50;
/** Rooms with more subscribers than this tick presence at 1/LARGE_ROOM_TICK_DIVISOR the rate. */
export const LARGE_ROOM_SUBSCRIBERS = 200;
export const LARGE_ROOM_TICK_DIVISOR = 4;
/** Cursors relayed per room tick (most recently active first); the rest are counted in `others`. */
export const MAX_RELAYED_CURSORS = 50;
/** Interest management (ADR 0203): a peer's cursor reaches a viewer while it is inside the viewer's viewport grown by this fraction of its width and height on each side (or while the viewer follows that peer). Clients hide cursors received outside it. */
export const PRESENCE_VIEW_MARGIN = 0.2;
/** Cursor/drag entries relayed to one viewer per presence tick; the rest wait for later ticks. */
export const MAX_VISIBLE_CURSORS = 20;
/** A peer's viewport changes reach non-followers at most this often (trailing edge: the last value always arrives). */
export const VIEWPORT_RELAY_MS = 1000;
/** Subscribers per page room. */
export const MAX_ROOM_SUBSCRIBERS = 5000;
/** Recent sequenced batches kept per room for fast catch-up (older ones come from Postgres). */
export const ROOM_RING_BYTES = 256 * 1024;
/** Process-wide cap on all rings; the oldest rings are trimmed first. */
export const RING_BUDGET_BYTES = 256 * 1024 * 1024;
/** Structural index: bytes per node (id f64 + parent slot i32 + kind u8 + flags u8). */
export const STRUCT_INDEX_BYTES_PER_NODE = 14;
/** Process-wide budget for structural indexes (LRU by last op; evicted indexes reload on demand). */
export const STRUCT_INDEX_BUDGET_BYTES = 4 * 1024 * 1024 * 1024;
/** An index with no ops for this long is dropped even if the room still has subscribers. */
export const STRUCT_INDEX_IDLE_MS = 10 * 60_000;
/** Above this a connection stops receiving presence (ops still flow). */
export const SEND_BUFFER_SOFT_BYTES = 1024 * 1024;
/** Above this the connection is closed with slow_consumer (it reconnects and catches up). */
export const SEND_BUFFER_HARD_BYTES = 8 * 1024 * 1024;
/** Per-connection inbound token buckets. */
export const OPS_MSGS_PER_SEC = 60;
export const OPS_BYTES_PER_SEC = 2 * 1024 * 1024;
export const PRESENCE_MSGS_PER_SEC = 25;
/** Per-user caps across all connections/tokens (abuse via many sockets). */
export const USER_OPS_PER_SEC = 2_000;
/** Per-user cap on node ids carried by DELETE / TRANSFORM / SET_GEOMETRY lists and CREATE_BULK / RESTORE blocks (SR-03); a token bucket with debt, so one MAX_BATCH_EXTRAS batch passes a full bucket. */
export const USER_IDS_PER_SEC = 2_000_000;
export const USER_CONNECTIONS = 50;
/** Rooms with no subscribers are dropped after this. */
export const ROOM_IDLE_EVICT_MS = 30_000;
/** Idle WebSocket timeout; clients ping every 25 s. */
export const IDLE_TIMEOUT_MS = 60_000;
/** Realtime token lifetime; clients refresh at 80% and reuse it across reconnects. */
export const REALTIME_TOKEN_TTL_S = 300;
/** clientId grant lifetime (reconnect window for unacked batches). */
export const CLIENT_GRANT_TTL_S = 24 * 3600;
/** Reconnect backoff: first retry uniformly in [0, RECONNECT_BASE_MS), doubling to RECONNECT_MAX_MS, full jitter. */
export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;
/** On a graceful drain the server spreads `going_away` retry times over this window. */
export const DRAIN_SPREAD_MS = 60_000;
/** Snapshot bytes are stored and streamed in chunks of this size (bounded memory per download). */
export const SNAPSHOT_CHUNK_BYTES = 1024 * 1024;
