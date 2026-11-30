# Sync client and protocol (`packages/sync-client`)

Owner: WP-D, then DC2 (wave 3). ADRs 0019, 0007, 0008, 0006, [0401](../decisions/0401-sync-client-rebase-and-settlement.md), [0410](../decisions/0410-sync-settlement-retire-and-stale-verdicts.md), [0103](../decisions/0103-bulk-transform-and-geometry-ops.md). Contracts: `shared/src/session.ts` (`SyncClient`, `DocSession`, `Gesture`), `messages.ts`, `codec.ts`, `presence.ts`. Server behaviour it relies on: realtime.md / ADR 0202.

## Current
Implemented (wave 1). DOM-free TypeScript for browsers and Node (MCP uses `@linorahq/sync-client/connection`).

```
packages/sync-client/src/
  connection.ts   RealtimeConnection: token reuse/refresh, WS lifecycle, hello (+ pipelined subscribes),
                  backoff, close codes, ping/idle, room routing. attach() = raw room for a replica;
                  openRoom() = RoomChannel with ACK promises for peers without a replica (MCP).
  session.ts      ReplicaSession (DocSession): replica, pending ops, per-key shadows, full rebase,
                  ACK settlement, tail matching, reload, gestures, undo/redo, presence.
  pending.ts      pending keys: (node, prop) -> {shadow, shadowSeq, last batch, live}; in-flight edits only
  undo.ts         UndoStack (limit 200) + gesture inverse compaction
  presence.ts     PresenceThrottle (<= 20 Hz, selection only on change) + PeerMap
  client.ts       RemoteSyncClient / createSyncClient: one connection per file, snapshot download, sessions
  local.ts        createLocalSession(doc) (offline, acked at once) + LocalHub (in-process sequencer)
  env.ts          injectable timers / WebSocket / fetch (tests run on a simulated clock)
```

### Connection lifecycle
1. `getRealtimeToken()` -> `{token, url, expiresAt}`; cached and reused across reconnects until 80% of its life; refreshed after a 4001 close or a failed upgrade. A 401/403 from the token call is fatal (`unauthorized` / `forbidden`).
2. WS `linora.v1, linora-rt.<token>`; `hello{protocol, rulesVersion, client, clientGrant?}` with the page subscribes pipelined behind it -> `welcome{clientId, clientGrant, role}`. The grant is kept so reconnects keep the id space (new clientIds are rate limited server-side).
3. Page open: `GET .../snapshot` (Content-Encoding gzip, inflated by fetch; `X-Linora-Seq`) -> `docs.decodeSnapshot` -> `subscribe{pageId, sinceSeq, pendingFromClientSeq?, mode:'live'}` -> tail -> `synced` -> live.
4. Reconnect: full-jitter backoff 1 s -> 30 s (`retryAfterMs` honoured). Close codes: 4001 new token, 4003 access revoked (fatal), 4009 version mismatch (fatal, app shows "reload"), 4010 retry after `retryAfterMs`. PING every 25 s; a socket silent for 60 s is closed and re-opened. `role_changed` reconnects with a fresh token to pick up the new role.

### Sending
Commits apply locally and join an open batch, sealed by a timer at most once per 16 ms (never inside the render loop; Node uses the same timer). Gesture SETs coalesce to the latest value per (node, prop) while unsent; gesture blob props (path points) are sent at most `LIVE_BLOB_HZ`. Messages are split at op boundaries to respect 4 MiB / 50,000 ops / `MAX_BATCH_EXTRAS` ids. TRANSFORM / SET_GEOMETRY ops above 262,144 ids (or more than fit a message) are split into id-range chunks at commit; the commit reports one verdict per op it was given. At most 64 batches in flight; further commits accumulate in the open batch until an ACK frees a slot. `busy`/`rate_limited` for clientSeq j: pause, resend only j after `retryAfterMs` (server-driven), and the later batches after j's ACK (ADR 0410). `protocol_error`/`too_large` settle that batch as rejected. A subscribe refused with busy/rate_limited/internal is retried after `retryAfterMs`. `RealtimeConnection.retryNow()` skips the backoff (the app calls it on `online` / tab visible).

### Optimistic replica: local = canonical + pending (ADR 0401)
- **Ordering assumption (ADR 0202):** per room, ACKs and BROADCASTs arrive in seq order, so every broadcast received while a batch is unacked was sequenced before it.
- **Property writes:** a pending key keeps the canonical value under it (`shadow`) and its seq. A remote write to a key with a live pending write only updates the shadow. An ACK settles each key by seq: our value if our seq is newer than the shadow's, else the shadow. This stays correct for dedupe ACKs that carry an older seq. CREATE / CREATE_BULK / RESTORE count as writes of every prop of the nodes they create.
- **Structure: full rebase.** When a remote batch changes structure (DELETE, RESTORE, PARENT_INDEX, CREATE_BULK), or while one of our DELETEs is pending (its revert block is a copy of the subtree and must include remote edits made under it), or when it creates nodes while a pending op is predicted to fail: revert every pending op (structural reverts applied as `sequenced`), write shadows, apply the remote batch, re-apply pending ops with `local` validation. Failing ops are predicted rejections, re-evaluated on every rebase (a later RESTORE can make them valid again). Cost O(pending ops), only on those batches.
- **ACK settlement:** removing an op the replica shows (rejected, or already in the base snapshot after a reload) always goes through a full rebase, so later reverts are recaptured from canonical values. Keys settle by replaying the batch's accepted writes in op order. An op the server accepted but the client predicted to fail means the replica is wrong: the page reloads. Batches settle in clientSeq order: when one settles, older ones still in flight were processed before it (their ACK was lost) and are retired. A rejection on a possible dedupe ACK that matches a prediction made since sending is a stale verdict, not a misprediction (ADR 0410). All counted in `session.stats`.
- **Bulk ops (ADR 0103):** pending TRANSFORM / SET_GEOMETRY revert with their exact SET_GEOMETRY inverse; remote bulk ops, and remote geometry writes on nodes they list, trigger a rebase; undo of a TRANSFORM is the opposite TRANSFORM.
- **Reconnect catch-up:** the tail replays our own committed batches as BROADCAST (client = us); they are matched to the oldest unacked batches by op bytes (accepted ops are an in-order subset) and settled in tail order. Remaining batches are resent after `synced`, with `pendingFromClientSeq`; a dedupe ACK settles them like any ACK.
- **Reload** (`snapshot_stale`, seq gap, mismatch): fetch a fresh snapshot, re-apply pending ops on it, swap `session.doc` (`onReload(cb)` fires; the editor also detects the identity change), resubscribe from its seq. Batches acked at or below the snapshot seq are already contained in it and are not re-applied. Re-applied pending RESTOREs are checked structurally only: snapshots carry no tombstones, but the server still holds them.
- Viewers: commits are refused locally (`NOT_ALLOWED`); `read_only` from the server downgrades the session and rolls back pending edits.

### Undo (ADR 0008)
Commits capture inverses (`apply(..., {inverse: true})`); undo/redo commit the inverse as a new transaction. Only this client's transactions are on the stacks. A gesture is one entry (inverse compacted to the earliest value per key). Undo of a DELETE commits RESTORE ops (original ids; other clients' ids are accepted while tombstoned, ADR 0101).

### Presence
`setPresence` merges fields and sends at most once per 50 ms (leading edge, then trailing), selection, tool and `follow` only when they change (> 1,000 ids become count + bounds). After a reconnect the full state is resent. Interest management (ADR 0203): a peer cursor received outside the local viewport + `PRESENCE_VIEW_MARGIN`, or left outside by a pan, is stored hidden unless that peer is followed; the server resends it when it enters the view. Incoming `PRESENCE_BATCH` / `peer_joined` / `peer_left` update `peers()` and `otherPeers` ("+N"); unknown clients get a placeholder identity until their `peer_joined`.

## How it protects the targets
No per-node memory (pending table = in-flight edits only, a few Maps); one message per frame at most; remote apply is O(changed ops) except the rebase cases above, which are O(pending ops); nothing runs inside the render loop (the engine drains doc changes on its next frame).

## Acceptance (WP-D) and status
- Convergence sim (`test/sim.test.ts`, fixed seed in CI, `LINORA_SYNC_SIM_SEEDS` for sweeps): 5 networked sessions over a simulated realtime tier using the real `ScanBatch` + `StructIndex`, ADR 0202 ordering/dedupe/busy floors, random latency, disconnects, journal trims (`snapshot_stale` reloads), busy retries, 20K ops (creates, edits, reparents incl. cycles, deletes, undo/redo, gestures). Every replica equals a journal replay byte for byte. Status (wave 3, with TRANSFORM / SET_GEOMETRY in the op mix): seeds 1-1000 all byte-identical, 0 extra rejections, 0 mismatches (20 stale dedupe verdicts in 9 seeds, 373 retired batches; ADR 0410). Before the fix 11/1,000 seeds failed, one with a real divergence.
- The sync.md conflict cases run end to end in both orders (`test/conflicts.test.ts`); reconnect resends dedupe, own-batch tail settlement, `snapshot_stale` recovery, presence <= 20 Hz, 64-in-flight backpressure, busy retry order, close codes and the MCP RoomChannel (`test/connection.test.ts`).
- `createLocalSession`, `LocalHub` and the networked session pass the same DocSession contract tests (`test/session.test.ts`).
- Live check against the real API + realtime: `node packages/sync-client/test/live.e2e.ts` (two writers, conflict + undo, presence, late joiner byte-identical).
