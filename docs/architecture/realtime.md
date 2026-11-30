# Realtime tier (`apps/realtime`)

Owner: WP-B, wave 3 R1. ADRs 0019 (validation authority), 0020 (runtime, capacity), 0021 (topology), 0011/0023 (auth, security), 0201 (rings, connections, send-buffer enforcement), 0202 (dedupe, retry floor, ordering), 0203 (presence interest management), 0204 (overload control), 0205 (owner memory, read lanes, drain, access re-check), 0803 (realistic load profile). Protocol: `shared/src/messages.ts`, `codec.ts`. Limits: `shared/src/limits.ts`.

## Wave 3 (R1) changes in one place
- **Presence (ADR 0203).** One PRESENCE_BATCH per recipient per room tick, built on the gateway.
  - Never the recipient's own entry. Cursors only from peers inside the recipient's viewport (+20% margin) or that it follows, with one exit update, at most 20 per frame.
  - Selection, tool and drag end go to everyone. Viewports go to followers every tick, to others at most once a second.
  - A pan refreshes peers that came into view. Unchanged updates are not relayed.
  - Frames are corked with the socket's pending broadcasts and allocate nothing per recipient.
- **Overload (ADR 0204).**
  - Bounded backlogs: 8 MiB per gateway/owner pair, admission counts the new payload. Presence is shed first (deferred or dropped, never queued).
  - A 256 MiB send budget per gateway closes the largest buffers first.
  - Retry floors are held at the gateway, with a probe: refused resends never reach an owner. retryAfterMs is exponential and server-driven (250 ms .. 8 s).
  - Op burst 64. Per-user id budget (SR-03); depleted buckets survive reconnects (SR-10).
- **Owner (ADR 0205).**
  - Catch-up rings and ACK caches are byte logs: O(1) objects per room or client, which fixes the CPU creep.
  - Two read lanes: subscribes never wait for index loads. Room loads and dedupe reads are batched.
  - Structure inflation is capped (SR-16).
- **Drain (ADR 0205).** Phases in shared memory, upgrades refused at once, gateways never terminated mid-handler.
- **Security.**
  - Open sockets are re-checked against the database on LISTEN reconnects and every 5 min (SR-04). The denylist allows 2 s of clock skew (SR-09).
  - PROXY v2 / X-Forwarded-For are honoured only from `LINORA_TRUSTED_PROXIES` (SR-05). IPv6 caps are per /64 (SR-10).
  - `/metrics` binds `LINORA_REALTIME_METRICS_HOST` (127.0.0.1 by default, SR-18). Subscribe needs files:read (SR-24).
  - Per-purpose token keys (SR-07).

## Current (wave 1, implemented)
The full pipeline runs over real sockets and threads and is covered by 49 tests (`npm test -w @linorahq/realtime`): auth, role/scope, ScanBatch, StructIndex, sequencing, COPY journal, ACK/BROADCAST, presence, revocation, drain and crash recovery.
- Validation uses packages/doc A1 (`@linorahq/doc/scan`, `@linorahq/doc/struct-index`) through `src/validation.ts`.
- Security controls tested in this tier: upgrade auth (bad, expired, foreign-key, wrong-file and `svc: 'api'` tokens), role/scope per OPS frame, page-to-file binding, connection caps, clientId allocation caps, control and frame size caps, presence validation, revocation and the denylist, slow consumers.
- Numbers come from the local harness (macOS, below). The 100k Linux load test is WP-H.

## Target (unchanged) and how it is built
One Node 26 process per box runs uWebSockets.js in worker threads. It never materializes a document.

```
apps/realtime/src/
  main.ts            process entry: config (refuses to start without secrets), SIGTERM/SIGINT -> drain
  supervisor.ts      main thread: SAB rings, spawn owners then gateways, LISTEN linora_auth/linora_file, /metrics, drain
  config.ts          LINORA_REALTIME_* knobs (+ DATABASE_URL, LINORA_TOKEN_KEYS, LINORA_BLOB_DIR from server-common)
  auth.ts            subprotocol token, rt/svc verification, denylist (iat-based), count-min connection caps
  ring.ts            SPSC SharedArrayBuffer ring: in-place reserve/commit, FRAG reassembly, overflow, waitAsync
  msgs.ts            ring message types and payload layouts
  presence.ts        typed-array presence tables: zero-copy validate + merge, delta/full encoding
  stats.ts           per-thread metrics in SABs, rendered by the main thread
  validation.ts      the only entry to rule code (ScanBatch, StructIndex) + scan-summary transport
  gateway/           uWS app per thread: upgrade auth, typed-array conn table, buckets, scan, presence, fan-out
  owner/             rooms, dedupe, sequencing, journal COPY, catch-up rings and tails, index loads, presence ticks
```

### Threads
- **Gateways:** `LINORA_REALTIME_GATEWAYS` threads, default 5 on Linux and 1 on macOS (no SO_REUSEPORT balancing there). Each is a uWS app on the shared port.
  - uSockets sets SO_REUSEPORT only on a nonzero port. With `LINORA_REALTIME_PORT=0` (tests, tools) and several gateways, gateway 0 learns a free port from a port-0 bind and binds it again by number, so the others can join it.
  - A start that fails after gateways are listening sets the shutdown phase, so each gateway closes its uWS sockets and exits; terminating a gateway with uWS sockets open aborts the process (`uv_loop_close() while having open handles`).
  - Per-socket state lives in typed arrays indexed by slot: role, scopes, clientId, owner, interned user/file/project/credential/name, token buckets, retry floor, up to 16 rooms, presence slot.
  - The only per-socket JS object is uWS's userData `{slot}` (upgrade-time data is dropped in `open`).
  - connIds carry a generation, so a late owner reply can never reach a reused slot.
- **Owners:** `LINORA_REALTIME_OWNERS` (2). A file maps to owner `fnv1a(fileId) % owners`.
- **Main:** supervision, `/metrics` (`LINORA_REALTIME_METRICS_PORT`), `LISTEN linora_auth` and `linora_file` (fanned out to gateways with `postMessage`; rare), drain.
- **Rings:** one per direction per gateway/owner pair (`LINORA_REALTIME_RING_BYTES`, 4 MiB). Record header `[len u32][type u8][flags u8][2][a u32][b u32]`. Payloads are written in place.
  - Messages above a quarter of the ring are fragmented, and a full ring queues locally in order (ADR 0201).
  - The local queue is bounded by admission (ADR 0204): gateways answer busy above 8 MiB including the new payload, owners refuse batches above 8 MiB, tails pause above 4 MiB.
  - Presence never queues. `reserveDirect` writes into the ring or fails.
  - Consumers drain at most 1,024 records or 2 ms per turn.
  - Measured cross-thread: 200k mixed messages incl. fragmented ones in ~60-80 ms, i.e. ~0.3-0.4 us/message.

### Connection lifecycle
1. **Upgrade** (`/v1/realtime?file=`). `Sec-WebSocket-Protocol: linora.v1, linora-rt.<token>`. `authenticate` runs before any allocation:
   - HMAC verify of a realtime token (`typ: 'rt'`) or a service token (`typ: 'svc'`, only `svc === 'docworker'`).
   - `fid` must equal `?file`.
   - Denylist check by `iat`.
   - Then the per-user (`USER_CONNECTIONS`) and per-IP (`LINORA_REALTIME_MAX_CONN_PER_IP`) caps.
     - The client address is the TCP peer, unless the peer is in `LINORA_TRUSTED_PROXIES`. Then it is the PROXY v2 source, or else the rightmost X-Forwarded-For hop that is not a trusted proxy (SR-05).
     - IPv6 addresses count per /64 (SR-10).
   - Rejections: 400 bad file id, 401 bad/expired/missing token, 403 wrong file / revoked / `svc: 'api'`, 429 caps, 503 draining. The `linora.v1` subprotocol is selected on success.
2. **hello.** `protocol` and `rulesVersion` must match (else `version_mismatch`, close 4009).
   - A valid `clientGrant` (`cg` token, same file and user) reclaims its clientId.
   - Otherwise the owner hands one out from the file's block of 1,024 (`update files set next_client_id = next_client_id + 1024`, one write per block).
   - `welcome` carries a fresh 24 h grant, role, color `PEER_COLORS[clientId % 10]`.
   - Control messages pipelined behind `hello` wait for `welcome` (at most 8).
   - Service subscribers get clientId 0.
   - Every allocation consumes the file's 16M id space, so new clientIds are capped per (file, user): burst 60, then 60/min. Over the cap -> `rate_limited`, close 4029; reconnects with a grant allocate nothing.
   - `need_client_id` is answered at most 4 times per socket.
3. **subscribe(pageId, sinceSeq, pendingFromClientSeq?, mode?).**
   - The owner creates the room on first use: page lookup (page, file and parent file not deleted), durable head = `max(page_ops.seq)`. Concurrent subscribers wait on that one load.
   - Errors: a page of another file or a missing page -> `not_found`; `sinceSeq > head` -> `seq_ahead`; duplicate -> `protocol_error`; over `MAX_ROOM_SUBSCRIBERS` -> `room_full`.
   - `pendingFromClientSeq` loads that client's journal rows first (ADR 0202).
   - `subscribed{room, peers (<= 50 most recently active), others}`, then the tail, then `synced{seq}`. Only at `synced` does the gateway subscribe the socket to the room topics `o<room>` (ops, peer events) and `p<room>` (presence).
   - Tails come from the room's catch-up ring (<= `ROOM_RING_BYTES`) when it covers `sinceSeq + 1`, else from Postgres. Waiting subscribers are batched into one read from the smallest `sinceSeq`; batches committed during the read are queued per subscriber and sent after the tail.
   - If the journal no longer holds `sinceSeq + 1`, the answer is `snapshot_stale`.
   - **Writer mode** (`mode: 'write'`, API op forwarding, ADR 0303): editor + `files:write` required. The server answers `subscribed{peers: []}` + `synced{head}` at once, then only ACKs and errors. The socket is invisible to peers and gets no broadcasts or presence.
   - **Service subscribers** (doc workers) are live but hidden: no peer events, no presence, ops refused with `read_only`.
4. **OPS** (gateway, per frame):
   - Header parse.
   - Role >= editor and `files:write` (else `read_only`).
   - Frame <= `MAX_MESSAGE_BYTES` (else `too_large`; above +64 KiB uWS closes with 1009).
   - Room subscribed on this socket (else `not_found`).
   - Retry floor and floor probe (ADR 0204). After busy or rate_limited on j, batches above j are refused here. Resent j travels alone, and later batches wait until it is answered.
   - Buckets:
     - `OPS_MSGS_PER_SEC`, with a burst of 64 so an in-flight window fits.
     - `OPS_BYTES_PER_SEC`, with debt allowed, so one 4 MiB batch passes a full bucket.
     - Per user and gateway thread: `USER_OPS_PER_SEC` for ops and `USER_IDS_PER_SEC` for node ids (SR-03).
     - Over a bucket -> `rate_limited` + floor, with retryAfterMs = max(bucket refill time, exponential backoff).
   - `ScanBatch` over the op list in place, timed into `linora_rt_scan_ns_per_op`. Malformed framing, or more than 1,048,576 ids + block nodes -> `protocol_error` with `clientSeq`; the socket stays open.
   - Busy when `backlog + payload` to the owner would exceed 8 MiB.
   - The ring record `{clientId, clientSeq, scan summary, op-list bytes}` goes to the owner. The summary is the BatchScan arrays as raw bytes, copied once. Above 65,536 ids it is a 16-byte header, and the owner re-scans the op bytes.
5. **Owner:**
   - Retry floor. `busy` after commit lag (> 200 ms) or a commit backlog, an owner-to-gateway backlog over 8 MiB, a full room queue (256), or a full index budget. It travels as a binary `O2G.BUSY` record; the gateway sets the floor and the retry delay.
   - Dedupe (ADR 0202).
   - Lazy index load, on the slow read lane:
     - The newest snapshot structure section at or below head, from the blob store or PG chunks.
     - Gunzipped with a cap of 14 B x MAX_NODES_PER_PAGE + 1 MiB (SR-16), then `fromStructure`, then journal-tail `replay`.
     - Index budget `STRUCT_INDEX_BUDGET_BYTES / owners`, LRU eviction of idle indexes, `busy` when full of active rooms.
   - `StructIndex.check`, timed into `linora_rt_check_ns_per_op`. `seq = ++next` if any op passed.
   - Accepted op ranges are sliced into one BROADCAST frame whose op list is also the journal row. The ACK is encoded once.
   - After the COPY commit: the ACK goes to the author (and to any duplicate that arrived meanwhile), and one PUBLISH per gateway with live subscribers. The author's gateway publishes from the author's socket, so the author is skipped.
6. **Presence (ADR 0203):**
   - **Gateway, inbound:** validates and merges frames into the socket's slot (`PRESENCE_MSGS_PER_SEC` bucket; invalid or over-rate frames are dropped silently). It also keeps the socket's own viewport and follow target, and forwards merged deltas once per `PRESENCE_TICK_MS`. A delta the ring cannot take stays merged and goes next tick.
   - **Ticks** are phase-aligned to wall-clock boundaries: gateways flush at `t % 50 == 0`, owners publish 8 ms later. Exactly one tick per boundary, never before it: a timer can fire up to about 1 ms early by `Date.now()`, and then waits for the boundary instead of ticking twice.
   - **Owner merge:** `mergeDiff` merges each delta into the peer's full state and marks the fields that changed. Unchanged updates stop here (idle suppression).
   - **Owner tick:** each tick (every 4th for rooms > `LARGE_ROOM_SUBSCRIBERS`) the owner writes one internal record per gateway with live members (`O2G.PRESENCE_ROOM`). It holds at most `MAX_RELAYED_CURSORS` changed peers, with their interest data, plus refresh groups for that gateway's members whose viewport or follow target changed.
   - **Gateway fan-out:** one PRESENCE_BATCH per live recipient, corked with its pending broadcasts:
     - no own entry;
     - cursor/drag only in view (+ margin), from a followee, or one exit update, at most `MAX_VISIBLE_CURSORS`;
     - selection, tool and drag end to all;
     - viewports to followers every tick, others every `VIEWPORT_RELAY_MS`;
     - refresh entries for that recipient.
   - Joiners get one unicast batch with the full state of up to 50 peers (ended drags and hidden cursors omitted; follow never relayed).
   - Never journaled. Shed first under backpressure.
7. **Close / unsubscribe:**
   - The socket leaves its rooms: peer_left, presence slot freed.
   - A room with no subscribers is evicted after `ROOM_IDLE_EVICT_MS` once nothing is in flight; this frees its index, ring and presence.
   - An index with no ops for `STRUCT_INDEX_IDLE_MS` is dropped.

### Journal commit
- Per owner: at most one `COPY page_ops (...) FROM STDIN (FORMAT binary)` in flight. A new one starts once 10 ms have passed since the last start, or at 1 MiB, on the dedicated commit connection.
- Fully rejected batches travel through the same queue without a row, so ACKs keep their order.
- Transient errors retry with backoff. A unique violation resets only the conflicted rooms (ADR 0202).
- New batches get `busy` when the oldest waiting batch is > 200 ms old or the backlog is > `COMMIT_BACKLOG_BYTES`.
- `UPDATE pages SET head_seq = greatest(...), tail_ops/tail_bytes/tail_deletes += delta, last_op_at` runs at most once per second, batched with `unnest`. `tail_deletes` counts accepted DELETE ops (the compactor's delete rule, ADR 0312).
- Reads use two lanes of one connection each (ADR 0205):
  - fast: page info (batched, up to 512 rooms per query), dedupe rows (batched), catch-up tails;
  - slow: index loads.
- Everything on the commit connection (COPY, clientId blocks, the pages update) runs through one serial lane. postgres.js refuses any query while a COPY is in flight on its connection (COPY_IN_PROGRESS, found by WP-H's load test); a regression test holds a COPY open behind a table lock.

### Revocation, file events, drain
- **linora_auth** (payloads from `@linorahq/server-common` `auth-events.ts`). All events also enter the gateways' denylist for one token TTL, keyed by `iat <= event time`, so tokens minted after a re-add work again.
  - `cred_revoked`: error `unauthorized` + close 4001 for sockets with that `sid`.
  - `member_removed`: `file_event: access_revoked` + close 4003.
  - `project_deleted` / `file_deleted`: `file_event: file_deleted` + close 4003.
  - `role_changed`: lowers the live role (ops then get `read_only`), `file_event: role_changed`; an upgrade needs a re-minted token.
- **linora_file**: `file_event{pages_changed|file_renamed}` is published to the file topic `f<fileId>`.
- **Access re-check (SR-04).** On every LISTEN reconnect and every `LINORA_REALTIME_RECHECK_S` (300 s), the main thread collects the open sockets' (credential, user, project, file, role) tuples from the gateways.
  - It checks them in batched queries (sessions, api_tokens, users, members, projects, files).
  - Each failure is applied as the linora_auth event it stands for.
  - The denylist matches `iat <= at + 2 s` (SR-09).
- **Drain** (SIGTERM). Phases travel in a shared-memory control word (ADR 0205): upgrades see them at once, gateways acknowledge from their own loop, each phase waits up to 30 s, and no gateway is terminated inside a handler.
  1. Close the listen sockets; OPS are no longer accepted (they stay pending at the client).
  2. Owners flush their journals.
  3. ACKs in the rings are delivered.
  4. `going_away{retryAfterMs uniform in [0, DRAIN_SPREAD_MS)}` (fatal), close 4010.
  5. Threads exit by themselves.

### Close codes
4001 unauthorized/revoked (do not retry with the same token), 4002 protocol (control message too large), 4003 access revoked or file deleted, 4009 version mismatch (reload), 4010 going away (retry after `retryAfterMs`), 4029 too many new clientIds (reconnect with the grant), 1009 frame too large (uWS). Sockets closed for exceeding the hard send-buffer cap get no close frame: reconnect and catch up.

### Guarantees clients rely on (tested)
- ACK and BROADCAST go out in commit order per room and connection; the author gets ACK S instead of BROADCAST S. Dedupe ACKs are the one exception (original, older seq).
- Tails contain the client's own committed batches as BROADCAST.
- Duplicates get their original verdict; resends never re-sequence (ADR 0202).
- After `busy`/`rate_limited` on j, nothing after j is processed until j is resent.

### Validation
`validation.ts` is the only module that imports rule code: `scanBatch` and `createBatchScan` from `'@linorahq/doc/scan'`, `structIndexFactory` from `'@linorahq/doc/struct-index'`.
- `scanBatch(bytes, start, end, client, scan)` covers the op list `n op*n`. Offsets are absolute in the frame. The gateway scans the received frame in place.
- The owner calls `check` exactly once per batch (the index bumps its own seq iff an op passed) and `replay` once per journal row when loading. Failing ops are no-ops in `replay`.
- RESTORE is re-framed like CREATE_BULK; tombstone checks live in the index (CFST format 2).

### Configuration
- Listening: `LINORA_REALTIME_PORT` (8788), `LINORA_REALTIME_HOST` (127.0.0.1 in dev, 0.0.0.0 in production).
- Metrics: `LINORA_REALTIME_METRICS_PORT` (9464, -1 = off), `LINORA_REALTIME_METRICS_HOST` (127.0.0.1; deploys set the private interface).
- Threads and rings: `LINORA_REALTIME_GATEWAYS`, `LINORA_REALTIME_OWNERS`, `LINORA_REALTIME_RING_BYTES` (4 MiB).
- Caps and checks: `LINORA_REALTIME_MAX_CONN_PER_IP` (2000), `LINORA_TRUSTED_PROXIES` (CIDRs, default none), `LINORA_REALTIME_RECHECK_S` (300).
- Shared: `DATABASE_URL`, token keys (`LINORA_TOKEN_KEYS` master or the per-purpose `LINORA_TOKEN_KEYS_RT`, `_CG`, `_SVC_DOCWORKER`), `LINORA_BLOB_DIR`.
- Postgres connections per instance: 2 owners x (1 commit + 2 read lanes) + 1 LISTEN + 1 re-check = 8.

### Metrics (`/metrics`, per thread label)
- Connections and upgrades: connections, upgrades accepted and rejected.
- Inbound traffic: messages and bytes in, batches, ops scanned.
- Verdicts and refusals: stateless and structural rejections, `read_only`, `rate_limited`, `protocol_error`, busy, duplicates.
- Presence: in, dropped, deferred, idle, shed; frames and entries out, recipients skipped, refresh entries.
- Overload (ADR 0204): floor refusals, busy relayed, gateway backlog busy, owner backpressure busy, send buffered bytes, send-budget closes.
- Sockets: slow-consumer closes, soft-backpressure sockets, publishes and unicasts, revocation and re-check closes.
- Owner state: ring backlogs, rooms, members, resident indexes and bytes, index loads and waiting loads, catch-up ring bytes.
- Postgres: commits, commit errors, commit backlog, tail reads, batched room and dedupe lookups, owner re-scans. Histograms: ScanBatch ns/op, StructIndex.check ns/op, COPY ms, rows per COPY, owner ACK latency. Process: RSS, heap, external, user and system CPU.

## How it protects the targets
Memory grows with sockets (typed-array slots, interned strings, uWS) and per room. Structural indexes exist only for rooms being edited, within a budget. Nothing per node or per property is kept outside the index. CPU: zero-copy scan, one encode per broadcast, native fan-out straight from the ring, coalesced presence, no per-message allocation on the ring path. Latency: 10 ms commit window, bounded drains.

## Measured (local harness, wave 1)
`node --env-file-if-exists=.env apps/realtime/bench/harness.ts --clients 10000 --runs 3 --seconds 10 --presence`.
- Setup: server as a child process (1 gateway, 2 owners), raw-TCP clients in the harness process.
- Machine: MacBook (darwin/arm64, Node 26.4), Docker Postgres. Shared with other agents: medians of 3 runs.
- Room mix: ADR 0020 scaled (60% in rooms of 3, 30% in rooms of 30, 10% in one room of 1,000).
- Editors: 26% (1 per 3-room, 6 per 30-room). Each sends 2 batches/s of 5 SETs at independent phases.
- Validation uses the local stub.

| Metric (10,000 subscribed sockets, 2,600 editors) | Median of 3 | Range |
|---|---|---|
| Server RSS growth per socket, whole population / marginal second half | 6.3 KB / 4.2 KB | 5.3-6.6 / 2.3-5.0 KB |
| of which JS per socket (V8 heap + typed arrays, all threads, after GC) | 0.72 KB + 1.31 KB | |
| Total RSS with 10k sockets (4 threads incl. 4 V8 isolates) | 325 MB | 310-336 MB |
| Idle CPU with 10k sockets | 1.5% of one core | 1.4-1.9% |
| Op load handled | 26.0k ops/s, 5.2k batches/s, 48k frames out/s | |
| CPU per op, total / user space | 25.6 us / 5.5 us | 23.8-25.6 / 5.0-5.6 |
| CPU per batch (5 ops, avg fan-out 9.2), total / user space | 128 us / 27.6 us | |
| CPU per delivered frame, total (macOS loopback kernel dominated) | 13.9 us | 12.9-13.9 |
| ScanBatch p50 (A1, server histogram) | <= 100 ns/op | |
| StructIndex.check p50 (A1, server histogram) | <= 100 ns/op | |
| Journal COPY p50 / p99 | 5 / 50 ms | p99 50-100 |
| Owner receive -> ACK sent, p50 / p99 (server histogram) | 15 / 100 ms | p99 50-200 |
| ACK seen by the client, p50 / p99 | 27 / 96 ms | p99 93-237 |
| Presence: 35k cursor msgs/s in, 3.2k batches/s out; CPU per msg total / user | 6.9 / 1.2 us | |
| Cursor latency sender -> peer, aligned ticks, p50 / p99 (test, 3 runs) | 26 / 46 ms | p99 45-47 |
| Revocation (real NOTIFY) to socket closed | 10-40 ms | (tests) |
| Ring, cross-thread, per message | ~0.3-0.4 us | (test) |

Projection to the ADR 0020 load (100k sockets, 40k batches/s, ~416k presence msgs/s): user-space RSS ~0.4-0.65 GB for sockets plus rooms, indexes and isolates, within the 4 GB budget. User-space CPU ~1.1 cores for ops (27.6 us x 40k) plus ~0.5 cores for presence, which matches ADR 0020's 1.9-core estimate. Kernel cost per frame must be measured on Linux (WP-H). The local p99 ACK latency (100 ms) misses the 50 ms target on this shared Mac with Docker Postgres (COPY p99 50-100 ms while other agents' suites hit the same database; a plain commit takes ~1 ms). It must be re-measured on the reference setup.

What the numbers mean:
- Per-socket RSS is user space only. Kernel socket buffers (~3 KB idle, ADR 0020) come on top.
- On macOS loopback, the kernel dominates CPU per delivered frame (each frame is a loopback TCP write that wakes the client process). User-space CPU is the part this code controls; Linux numbers come from WP-H.
- Client-side ACK latency includes the single-threaded harness client reading ~48k frames/s; the server-side histogram is authoritative.

## Measured at 100k (wave 3, R1; Docker Desktop Linux VM, server pinned to 8 vCPU, generator on the remaining 6)
Reports: tools/loadtest/results/2026-11-28-*-100000c-docker-*.md.
- **Realistic profile (ADR 0803)**, 20-min window:
  - presence p99 90.1 ms (rooms <= 200);
  - op broadcast p99 53.2 ms overall: small rooms 43.0, medium 47.1, 1,000-rooms 65.5. Server-side ACK p99 is <= 20 ms; the generator was saturated;
  - CPU 3.43 cores (42.9%), about 8 us per message counting kernel time; RSS 1.73 GB;
  - kill: 0 acked ops lost, 100% back in 23.8 s; drain storm: 100% back in 62.2 s.
- **Stress profile (ADR 0020 mix at full rates):**
  - alive with bounded RSS (2.6 GB);
  - no livelock: >= 54k ops/s accepted in every slice (0 before R1); verdicts all correct;
  - after the load drop, the backlog cleared in 25 s. The remaining load (20% editors, all in view) still saturates one instance's gateways.
- Validation p50 per op at 2.5k batches/s: ScanBatch <= 500 ns, check <= 300 ns (fixed costs per small batch; <= 100 ns at 10k batches/s in WP-H).

## Acceptance (WP-B, final numbers with WP-H)
- 100k connections on 8 vCPU / 16 GB at the ADR 0020 load: RSS <= 4 GB, CPU <= 60%, op broadcast p99 < 50 ms, presence p99 < 100 ms, validation <= 300 ns/op p50. *Pending WP-H; local projections above.*
- Ack-after-commit: killing the process never loses an acknowledged batch; resent batches dedupe. *Met (`test/crash.test.ts`, SIGKILL during a pending commit).*
- Overload (ADR 0204), *met in `test/overload.test.ts`*:
  - bounded gateway backlog under a stalled owner;
  - no amplification from resend-all clients;
  - subscribes never blocked by index loads.
- Drain under load exits cleanly (*met, `test/drain.test.ts`*).
- A viewer cannot send ops (*met*). A revoked token's sockets close within 1 s (*met; ~10-40 ms via real NOTIFY*). A socket over the hard send-buffer cap is closed and recovers by reconnecting (*met, `test/backpressure.test.ts`*).
