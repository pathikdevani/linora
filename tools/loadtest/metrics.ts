// Server-side measurements: the realtime /metrics endpoint (Prometheus text, per-thread labels) and, in Docker
// mode, the container's cgroup (CPU incl. kernel time, memory incl. kernel socket buffers).

export type Prom = Map<string, number>;

export function parseProm(text: string): Prom {
  const m: Prom = new Map();
  for (const line of text.split('\n')) {
    if (!line || line.charCodeAt(0) === 35) continue; // '#'
    const i = line.lastIndexOf(' ');
    if (i <= 0) continue;
    const key = line.slice(0, i);
    const v = Number(line.slice(i + 1));
    if (!Number.isNaN(v)) m.set(key, (m.get(key) ?? 0) + v);
  }
  return m;
}

/** Sum of a metric over all label sets (threads). */
export function sumMetric(m: Prom, name: string): number {
  let s = 0;
  for (const [k, v] of m) if (k === name || (k.startsWith(name) && k.charCodeAt(name.length) === 123)) s += v; // '{'
  return s;
}

/** q-quantile (bucket upper bound) of a histogram summed over threads, optionally over the window since `base`. */
export function histQuantile(m: Prom, name: string, q: number, base?: Prom): number {
  const buckets = new Map<number, number>();
  const prefix = name + '_bucket{';
  for (const [k, v] of m) {
    if (!k.startsWith(prefix)) continue;
    const le = /le="([^"]+)"/.exec(k)?.[1];
    if (le === undefined) continue;
    const b = le === '+Inf' ? Infinity : Number(le);
    buckets.set(b, (buckets.get(b) ?? 0) + v - (base?.get(k) ?? 0));
  }
  const sorted = [...buckets.entries()].sort((a, b) => a[0] - b[0]);
  const total = sorted.length ? sorted[sorted.length - 1][1] : 0;
  if (!(total > 0)) return NaN;
  for (const [le, c] of sorted) if (c >= q * total) return le;
  return NaN;
}

export function histCount(m: Prom, name: string, base?: Prom): number {
  return sumMetric(m, name + '_count') - (base ? sumMetric(base, name + '_count') : 0);
}

export function histMean(m: Prom, name: string, base?: Prom): number {
  const n = histCount(m, name, base);
  return n > 0 ? (sumMetric(m, name + '_sum') - (base ? sumMetric(base, name + '_sum') : 0)) / n : NaN;
}

export async function scrape(url: string, timeoutMs = 5000): Promise<Prom> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return parseProm(await res.text());
}

/** Scalars sampled over time (one row per sample). */
export const SAMPLE_FIELDS = {
  rss: 'process_resident_memory_bytes',
  heapMain: 'nodejs_heap_used_bytes',
  heapThreads: 'linora_rt_thread_heap_used_bytes',
  external: 'nodejs_external_memory_bytes',
  cpuUser: 'process_cpu_user_seconds_total',
  cpuSys: 'process_cpu_system_seconds_total',
  connections: 'linora_rt_connections',
  rooms: 'linora_rt_rooms',
  members: 'linora_rt_room_members',
  upgrades: 'linora_rt_upgrades_total',
  upgradesRejected: 'linora_rt_upgrades_rejected_total',
  msgsIn: 'linora_rt_messages_in_total',
  bytesIn: 'linora_rt_bytes_in_total',
  opsBatches: 'linora_rt_ops_batches_total',
  opsScanned: 'linora_rt_ops_scanned_total',
  opsStatelessRejected: 'linora_rt_ops_stateless_rejected_total',
  opsAccepted: 'linora_rt_ops_accepted_total',
  opsRejected: 'linora_rt_ops_rejected_total',
  batches: 'linora_rt_batches_total',
  batchesCommitted: 'linora_rt_batches_committed_total',
  commits: 'linora_rt_commits_total',
  commitErrors: 'linora_rt_commit_errors_total',
  commitBacklog: 'linora_rt_commit_backlog_bytes',
  busy: 'linora_rt_busy_total',
  rateLimited: 'linora_rt_rate_limited_total',
  readOnly: 'linora_rt_read_only_total',
  protocolErrors: 'linora_rt_protocol_errors_total',
  duplicates: 'linora_rt_duplicate_batches_total',
  presenceIn: 'linora_rt_presence_in_total',
  presenceDropped: 'linora_rt_presence_dropped_total',
  presenceBatches: 'linora_rt_presence_batches_total',
  publishes: 'linora_rt_publishes_total',
  unicasts: 'linora_rt_unicasts_total',
  slowConsumers: 'linora_rt_slow_consumer_closes_total',
  softBackpressure: 'linora_rt_soft_backpressure_sockets',
  ringBacklogGw: 'linora_rt_ring_backlog_bytes',
  ringBacklogOwner: 'linora_rt_owner_ring_backlog_bytes',
  indexes: 'linora_rt_struct_indexes',
  indexBytes: 'linora_rt_struct_index_bytes',
  indexLoads: 'linora_rt_struct_index_loads_total',
  catchupRingBytes: 'linora_rt_catchup_ring_bytes',
  tailReads: 'linora_rt_tail_reads_total',
} as const;
export type SampleField = keyof typeof SAMPLE_FIELDS;

export interface CgroupSample {
  /** cgroup v2 cpu.stat usage/user/system in seconds (whole container). */
  cpu: number;
  user: number;
  sys: number;
  /** memory.current (bytes): user memory + page cache + kernel incl. socket buffers. */
  mem: number;
  /** memory.stat fields (bytes). */
  anon: number;
  sock: number;
  kernel: number;
}

export interface Sample {
  /** Seconds since run start. */
  t: number;
  phase: string;
  v: Record<SampleField, number>;
  cg?: CgroupSample;
  /** Generator state at the sample: live / pending / backoff clients, worst worker CPU % and lag p99 (ms). */
  gen?: { live: number; pending: number; backoff: number; cpuMax: number; lagMax: number; framesInPerS?: number; framesOutPerS?: number };
  /** Cumulative CPU ticks (1/100 s, user + system) per server thread (docker / Linux local). */
  threads?: Record<string, number>;
}

export function sampleOf(m: Prom, t: number, phase: string, cg?: CgroupSample): Sample {
  const v = {} as Record<SampleField, number>;
  for (const k of Object.keys(SAMPLE_FIELDS) as SampleField[]) v[k] = sumMetric(m, SAMPLE_FIELDS[k]);
  return { t, phase, v, cg };
}

export function parseCgroup(cpuStat: string, memCurrent: string, memStat: string): CgroupSample {
  const kv = (s: string) => {
    const o: Record<string, number> = {};
    for (const line of s.split('\n')) {
      const [k, v] = line.trim().split(/\s+/);
      if (k && v !== undefined) o[k] = Number(v);
    }
    return o;
  };
  const c = kv(cpuStat);
  const ms = kv(memStat);
  return {
    cpu: (c.usage_usec ?? NaN) / 1e6,
    user: (c.user_usec ?? NaN) / 1e6,
    sys: (c.system_usec ?? NaN) / 1e6,
    mem: Number(memCurrent.trim()),
    anon: ms.anon ?? NaN,
    sock: ms.sock ?? NaN,
    kernel: ms.kernel ?? NaN,
  };
}
