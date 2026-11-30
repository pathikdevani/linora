// Per-thread metrics in a SharedArrayBuffer: worker threads bump Float64 slots (single writer per buffer, no
// atomics, no messages); the main thread renders every thread's slots on GET /metrics with a `thread` label.

import type { MetricsRegistry } from '@linorahq/server-common';

type Kind = 'counter' | 'gauge';

export interface StatSchema<K extends string, H extends string> {
  scalars: Record<K, { slot: number; name: string; help: string; kind: Kind }>;
  hists: Record<H, { slot: number; name: string; help: string; buckets: readonly number[] }>;
  size: number;
}

export function defineStats<K extends string, H extends string>(
  scalars: Record<K, [name: string, help: string, kind: Kind]>,
  hists: Record<H, [name: string, help: string, buckets: readonly number[]]>,
): StatSchema<K, H> {
  let slot = 0;
  const s = {} as StatSchema<K, H>['scalars'];
  for (const k of Object.keys(scalars) as K[]) {
    const [name, help, kind] = scalars[k];
    s[k] = { slot: slot++, name, help, kind };
  }
  const h = {} as StatSchema<K, H>['hists'];
  for (const k of Object.keys(hists) as H[]) {
    const [name, help, buckets] = hists[k];
    h[k] = { slot, name, help, buckets };
    slot += buckets.length + 1 + 2; // counts incl. +Inf, sum, count
  }
  return { scalars: s, hists: h, size: slot };
}

export class Stats<K extends string, H extends string> {
  readonly f64: Float64Array;
  private readonly schema: StatSchema<K, H>;
  /** Slot index per scalar key (hot paths: `stats.f64[stats.i.x]++`). */
  readonly i: Record<K, number>;

  constructor(schema: StatSchema<K, H>, sab: SharedArrayBuffer) {
    this.schema = schema;
    this.f64 = new Float64Array(sab);
    this.i = {} as Record<K, number>;
    for (const k of Object.keys(schema.scalars) as K[]) this.i[k] = schema.scalars[k].slot;
  }

  static buffer(schema: StatSchema<string, string>): SharedArrayBuffer {
    return new SharedArrayBuffer(schema.size * 8);
  }

  inc(k: K, n = 1): void {
    this.f64[this.schema.scalars[k].slot] += n;
  }

  set(k: K, v: number): void {
    this.f64[this.schema.scalars[k].slot] = v;
  }

  observe(h: H, v: number): void {
    const d = this.schema.hists[h];
    const b = d.buckets;
    let i = 0;
    while (i < b.length && v > b[i]) i++;
    this.f64[d.slot + i]++;
    this.f64[d.slot + b.length + 1] += v;
    this.f64[d.slot + b.length + 2]++;
  }
}

/** Registers one thread's slots in the main thread's registry; values are read at scrape time. */
export function registerThreadStats(reg: MetricsRegistry, schema: StatSchema<string, string>, sab: SharedArrayBuffer, thread: string): void {
  const f64 = new Float64Array(sab);
  const labels = { thread };
  for (const d of Object.values(schema.scalars)) {
    if (d.kind === 'counter') {
      const c = reg.counter(d.name, d.help, labels);
      Object.defineProperty(c, 'value', { get: () => f64[d.slot] });
    } else {
      reg.gaugeFn(d.name, d.help, () => f64[d.slot], labels);
    }
  }
  for (const d of Object.values(schema.hists)) {
    const h = reg.histogram(d.name, d.help, d.buckets, labels);
    const n = d.buckets.length;
    Object.defineProperty(h, 'counts', { get: () => f64.subarray(d.slot, d.slot + n + 1) });
    Object.defineProperty(h, 'sum', { get: () => f64[d.slot + n + 1] });
    Object.defineProperty(h, 'count', { get: () => f64[d.slot + n + 2] });
  }
}

/** Reads a histogram's approximate quantile from its slots (bucket upper bound). For tests and the harness. */
export function histQuantile(schema: StatSchema<string, string>, f64: Float64Array, name: string, q: number): number {
  const d = schema.hists[name];
  const n = d.buckets.length;
  const total = f64[d.slot + n + 2];
  if (!total) return NaN;
  let cum = 0;
  for (let i = 0; i <= n; i++) {
    cum += f64[d.slot + i];
    if (cum >= q * total) return i < n ? d.buckets[i] : Infinity;
  }
  return Infinity;
}

const NS_BUCKETS = [50, 100, 150, 200, 300, 500, 1000, 2000, 5000, 20000];

export const GATEWAY_STATS = defineStats(
  {
    connections: ['linora_rt_connections', 'Open WebSocket connections.', 'gauge'],
    upgrades: ['linora_rt_upgrades_total', 'Accepted WebSocket upgrades.', 'counter'],
    upgradeRejected: ['linora_rt_upgrades_rejected_total', 'Rejected upgrades (bad/expired/revoked token, wrong file, caps, draining).', 'counter'],
    msgsIn: ['linora_rt_messages_in_total', 'Messages received from clients.', 'counter'],
    bytesIn: ['linora_rt_bytes_in_total', 'Bytes received from clients.', 'counter'],
    opsBatches: ['linora_rt_ops_batches_total', 'OPS batches forwarded to owners after ScanBatch.', 'counter'],
    opsScanned: ['linora_rt_ops_scanned_total', 'Ops scanned by ScanBatch.', 'counter'],
    opsStatelessRejected: ['linora_rt_ops_stateless_rejected_total', 'Ops rejected by ScanBatch.', 'counter'],
    readOnly: ['linora_rt_read_only_total', 'OPS frames refused for role/scope (read_only).', 'counter'],
    rateLimited: ['linora_rt_rate_limited_total', 'Frames refused by token buckets.', 'counter'],
    protocolErrors: ['linora_rt_protocol_errors_total', 'Malformed frames.', 'counter'],
    presenceIn: ['linora_rt_presence_in_total', 'Presence frames accepted.', 'counter'],
    presenceDropped: ['linora_rt_presence_dropped_total', 'Presence frames dropped (invalid, rate, viewer service).', 'counter'],
    presenceDeferred: ['linora_rt_presence_deferred_total', 'Presence flushes to owners deferred to the next tick (ring full; the delta is kept and merged).', 'counter'],
    presenceFramesOut: ['linora_rt_presence_frames_out_total', 'PRESENCE_BATCH frames sent (one per recipient per room tick, interest-filtered).', 'counter'],
    presenceEntriesOut: ['linora_rt_presence_entries_out_total', 'Peer entries in PRESENCE_BATCH frames sent.', 'counter'],
    presenceSkipped: ['linora_rt_presence_recipients_skipped_total', 'Recipients that got no frame for a room tick (nothing visible to them, or soft backpressure).', 'counter'],
    floorRefused: ['linora_rt_floor_refused_total', 'OPS refused at the gateway by a retry floor or an unanswered floor probe (never reach an owner).', 'counter'],
    busyRelayed: ['linora_rt_busy_relayed_total', 'busy answers from owners relayed to sockets (sets the gateway retry floor).', 'counter'],
    backlogBusy: ['linora_rt_backlog_busy_total', 'OPS answered busy at the gateway because the ring backlog to the owner was over budget.', 'counter'],
    sendBuffered: ['linora_rt_send_buffered_bytes', 'Bytes buffered in user space for this thread\'s sockets (sampled every sweep).', 'gauge'],
    budgetCloses: ['linora_rt_send_budget_closes_total', 'Sockets closed because the thread\'s total send buffers were over budget (largest first).', 'counter'],
    recheckCloses: ['linora_rt_recheck_closes_total', 'Sockets closed or downgraded by the periodic credential re-check (SR-04).', 'counter'],
    slowConsumers: ['linora_rt_slow_consumer_closes_total', 'Sockets closed at the hard send-buffer cap.', 'counter'],
    softBackpressure: ['linora_rt_soft_backpressure_sockets', 'Sockets currently above the soft send-buffer cap (no presence).', 'gauge'],
    publishes: ['linora_rt_publishes_total', 'Topic publishes (one native call fans out to N sockets).', 'counter'],
    unicasts: ['linora_rt_unicasts_total', 'Frames sent to one socket.', 'counter'],
    revocationCloses: ['linora_rt_revocation_closes_total', 'Sockets closed or downgraded by linora_auth events.', 'counter'],
    ringBacklog: ['linora_rt_ring_backlog_bytes', 'Bytes waiting for space in gateway->owner rings.', 'gauge'],
    heapUsed: ['linora_rt_thread_heap_used_bytes', 'V8 heap used by this thread (refreshed every second).', 'gauge'],
    external: ['linora_rt_thread_external_bytes', 'Off-heap memory (ArrayBuffers, typed arrays) owned by this thread.', 'gauge'],
  },
  {
    scanNs: ['linora_rt_scan_ns_per_op', 'ScanBatch cost per op (ns), per batch.', NS_BUCKETS],
  },
);

export const OWNER_STATS = defineStats(
  {
    rooms: ['linora_rt_rooms', 'Rooms (subscribed pages) on this owner.', 'gauge'],
    members: ['linora_rt_room_members', 'Room subscriptions on this owner.', 'gauge'],
    indexes: ['linora_rt_struct_indexes', 'Resident structural indexes.', 'gauge'],
    indexBytes: ['linora_rt_struct_index_bytes', 'Bytes of resident structural indexes.', 'gauge'],
    indexLoads: ['linora_rt_struct_index_loads_total', 'Structural index loads (snapshot structure + journal tail).', 'counter'],
    ringBytes: ['linora_rt_catchup_ring_bytes', 'Bytes of catch-up rings.', 'gauge'],
    batches: ['linora_rt_batches_total', 'Batches processed by the owner (structural check + sequencing).', 'counter'],
    batchesCommitted: ['linora_rt_batches_committed_total', 'Batches journaled (at least one op accepted).', 'counter'],
    opsAccepted: ['linora_rt_ops_accepted_total', 'Ops accepted and journaled.', 'counter'],
    opsRejected: ['linora_rt_ops_rejected_total', 'Ops rejected (stateless or structural).', 'counter'],
    duplicates: ['linora_rt_duplicate_batches_total', 'Resent batches answered from dedupe.', 'counter'],
    busy: ['linora_rt_busy_total', 'Batches refused with busy (commit lag/backlog, index budget).', 'counter'],
    commits: ['linora_rt_commits_total', 'Journal COPY statements.', 'counter'],
    commitErrors: ['linora_rt_commit_errors_total', 'Failed journal commits.', 'counter'],
    backlogBytes: ['linora_rt_commit_backlog_bytes', 'Accepted bytes waiting for the journal commit.', 'gauge'],
    presenceBatches: ['linora_rt_presence_batches_total', 'Room presence records published to gateways (one per room tick per gateway).', 'counter'],
    presenceIdle: ['linora_rt_presence_idle_total', 'Presence deltas that changed nothing (idle cursor resent) and were not relayed.', 'counter'],
    presenceShed: ['linora_rt_presence_shed_total', 'Room presence records dropped because the owner->gateway ring was full.', 'counter'],
    presenceRefresh: ['linora_rt_presence_refresh_total', 'Refresh entries sent (peers that came into a recipient\'s view, or a new followee).', 'counter'],
    backpressureBusy: ['linora_rt_backpressure_busy_total', 'Batches answered busy because an owner->gateway ring backlog was over budget.', 'counter'],
    rescans: ['linora_rt_owner_rescans_total', 'Batches re-scanned on the owner because their id lists were too large for the ring summary.', 'counter'],
    pageLookups: ['linora_rt_page_lookups_total', 'Batched room loads (page + head) issued to Postgres.', 'counter'],
    clientLookups: ['linora_rt_client_lookups_total', 'Batched dedupe reads (resubscribes with pending batches) issued to Postgres.', 'counter'],
    indexWaiting: ['linora_rt_struct_index_loads_waiting', 'Structural index loads waiting for the slow read lane.', 'gauge'],
    tailReads: ['linora_rt_tail_reads_total', 'Journal tail reads from Postgres (catch-up beyond the ring).', 'counter'],
    ringBacklog: ['linora_rt_owner_ring_backlog_bytes', 'Bytes waiting for space in owner->gateway rings.', 'gauge'],
    heapUsed: ['linora_rt_thread_heap_used_bytes', 'V8 heap used by this thread (refreshed every second).', 'gauge'],
    external: ['linora_rt_thread_external_bytes', 'Off-heap memory (ArrayBuffers, typed arrays) owned by this thread.', 'gauge'],
  },
  {
    commitMs: ['linora_rt_commit_ms', 'Journal COPY latency (ms).', [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000]],
    commitRows: ['linora_rt_commit_rows', 'Rows per journal COPY.', [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000]],
    checkNs: ['linora_rt_check_ns_per_op', 'StructIndex.check cost per op (ns), per batch.', NS_BUCKETS],
    ackMs: ['linora_rt_ack_ms', 'Owner receive -> ACK sent (ms), includes the group-commit wait.', [1, 2, 5, 10, 15, 20, 30, 50, 100, 200, 500]],
  },
);

export type GatewayStats = Stats<keyof typeof GATEWAY_STATS.scalars & string, keyof typeof GATEWAY_STATS.hists & string>;
export type OwnerStats = Stats<keyof typeof OWNER_STATS.scalars & string, keyof typeof OWNER_STATS.hists & string>;

