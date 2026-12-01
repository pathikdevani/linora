// Doc-worker and compactor configuration (docs/architecture/doc-workers.md). Shared settings (DATABASE_URL,
// LINORA_TOKEN_KEYS, LINORA_BLOB_DIR, log level) come from server-common; tier knobs from LINORA_DOCWORKER_* and
// LINORA_COMPACTOR_*. Missing secrets refuse to start (ADR 0023).

import { envReader, loadServerConfig, trimTrailingSlashes, type Env, type ServerConfig } from '@linorahq/server-common';
import { DELETE_RULE } from './compactor/writes.ts';

export const DEFAULT_DOCWORKER_PORT = 8790;
export const DEFAULT_DOCWORKER_METRICS_PORT = 9466;
export const DEFAULT_COMPACTOR_METRICS_PORT = 9467;
const GiB = 1024 * 1024 * 1024;
const MiB = 1024 * 1024;

export type SnapshotStoreKind = 'blob' | 'pg';

export interface WorkerConfig {
  server: ServerConfig;
  /** Bind address. Doc workers are internal only: 127.0.0.1 in dev, the private interface in production. */
  host: string;
  /** HTTP port the API proxies to (LINORA_DOCWORKER_PORT). 0 = ephemeral (tests). */
  port: number;
  /** Prometheus /metrics + /healthz (LINORA_DOCWORKER_METRICS_PORT). 0 = ephemeral, -1 = disabled. */
  metricsPort: number;
  /** Bind address of the metrics listener (LINORA_DOCWORKER_METRICS_HOST, default 127.0.0.1; SR-18). */
  metricsHost: string;
  /** Hard cap on materialized pages (sum of doc.bytes()) per process (LINORA_DOCWORKER_MAX_BYTES). */
  maxBytes: number;
  /** Exit (supervisor restarts) when RSS exceeds this; default 1.5 x maxBytes + 256 MiB (fragmentation guard). */
  rssLimitBytes: number;
  /** Realtime base URL for following live pages (ws://host:port); '' = no live follow (journal catch-up per request). */
  realtimeUrl: string;
  /** Postgres pool size (2-4, ADR 0010). */
  dbPool: number;
  /** Max time a minSeq request waits for read-your-writes. */
  minSeqWaitMs: number;
  /** Per-request CPU budget for render (resvg) before 503. */
  renderTimeoutMs: number;
  /** Time budget of one find() walk (LINORA_DOCWORKER_FIND_BUDGET_MS): then truncated + cursor (SR-01, ADR 0704). */
  findBudgetMs: number;
  /** Hard wall-clock cap on the synchronous work of one query (LINORA_DOCWORKER_QUERY_TIMEOUT_MS): then 503. 0 = off. */
  queryTimeoutMs: number;
  /** RSS cap of the PNG rasterizer child (LINORA_DOCWORKER_RASTER_RSS_LIMIT): it exits, the render answers 503 (SR-08). */
  rasterRssLimitBytes: number;
}

export interface CompactorConfig {
  server: ServerConfig;
  host: string;
  metricsPort: number;
  /** Bind address of the metrics listener (LINORA_COMPACTOR_METRICS_HOST, default 127.0.0.1; SR-18). */
  metricsHost: string;
  /** Memory cap per process (LINORA_COMPACTOR_MAX_BYTES): pages estimated above it are left to a large pool; the process exits when RSS exceeds it. */
  maxBytes: number;
  /** Exit after this many jobs (LINORA_COMPACTOR_MAX_JOBS; 0 = never), returning all memory to the OS. */
  maxJobs: number;
  /** Idle poll interval when no page qualifies. */
  pollMs: number;
  /** Where new snapshots go: the blob store (LINORA_BLOB_DIR) or Postgres chunks. */
  store: SnapshotStoreKind;
  /**
   * Claim only pages with at least this many nodes (LINORA_COMPACTOR_MIN_NODES, default 0): a large-memory compactor
   * (bigger LINORA_COMPACTOR_MAX_BYTES) dedicated to the pages regular compactors leave alone (ADR 0706).
   */
  minNodes: number;
  /** Compaction thresholds (ADR 0010). */
  tailOps: number;
  tailBytes: number;
  tailAgeS: number;
  /**
   * Delete rule (ADR 0312): snapshot node floor, seconds without ops, and the minimum age of the newest snapshot:
   * max(deleteIntervalS, node count x deleteIntervalUsPerNode µs).
   */
  deleteMinNodes: number;
  deleteQuietS: number;
  deleteIntervalS: number;
  deleteIntervalUsPerNode: number;
  /** Lease length; renewed while a job runs. */
  leaseS: number;
  /** Cleanup jobs (deleted pages' journal + snapshots, expired sessions) at most this often. */
  cleanupMs: number;
  /** Worker id in compaction_leases. */
  workerId: string;
}

function realtimeBase(env: Env): string {
  const raw = (env.LINORA_REALTIME_INTERNAL_URL ?? '').trim() || (env.LINORA_REALTIME_URL ?? '').trim();
  return trimTrailingSlashes(raw);
}

export function loadWorkerConfig(env: Env = process.env): WorkerConfig {
  // SR-07: a worker verifies the API's service tokens and signs its own for realtime; it cannot mint user tokens.
  const server = loadServerConfig(env, { tokenPurposes: ['svc:api', 'svc:docworker'] });
  const r = envReader(env);
  const host = r.str('LINORA_DOCWORKER_HOST', '127.0.0.1');
  const port = r.int('LINORA_DOCWORKER_PORT', DEFAULT_DOCWORKER_PORT, { min: 0, max: 65535 });
  const metricsPort = r.int('LINORA_DOCWORKER_METRICS_PORT', DEFAULT_DOCWORKER_METRICS_PORT, { min: -1, max: 65535 });
  const metricsHost = r.str('LINORA_DOCWORKER_METRICS_HOST', '127.0.0.1');
  const maxBytes = r.int('LINORA_DOCWORKER_MAX_BYTES', 2 * GiB, { min: 16 * MiB });
  const rssLimitBytes = r.int('LINORA_DOCWORKER_RSS_LIMIT', Math.round(maxBytes * 1.5) + 256 * MiB, { min: 64 * MiB });
  const dbPool = r.int('LINORA_DOCWORKER_DB_POOL', 4, { min: 1, max: 16 });
  const realtimeUrl = realtimeBase(env);
  if (realtimeUrl && !/^wss?:\/\//.test(realtimeUrl)) r.problem('LINORA_REALTIME_INTERNAL_URL / LINORA_REALTIME_URL must start with ws:// or wss://');
  if (port !== 0 && port === metricsPort) r.problem('LINORA_DOCWORKER_METRICS_PORT must differ from LINORA_DOCWORKER_PORT');
  const findBudgetMs = r.int('LINORA_DOCWORKER_FIND_BUDGET_MS', 100, { min: 1, max: 60_000 });
  const queryTimeoutMs = r.int('LINORA_DOCWORKER_QUERY_TIMEOUT_MS', 2000, { min: 0, max: 600_000 });
  if (queryTimeoutMs > 0 && queryTimeoutMs <= findBudgetMs) r.problem('LINORA_DOCWORKER_QUERY_TIMEOUT_MS must exceed LINORA_DOCWORKER_FIND_BUDGET_MS');
  const rasterRssLimitBytes = r.int('LINORA_DOCWORKER_RASTER_RSS_LIMIT', 512 * MiB, { min: 32 * MiB });
  r.done();
  return { server, host, port, metricsPort, metricsHost, maxBytes, rssLimitBytes, realtimeUrl, dbPool, minSeqWaitMs: 2000, renderTimeoutMs: 5000, findBudgetMs, queryTimeoutMs, rasterRssLimitBytes };
}

export function loadCompactorConfig(env: Env = process.env): CompactorConfig {
  // Compactors sign nothing and verify nothing: no token keys needed.
  const server = loadServerConfig(env, { tokenKeys: false });
  const r = envReader(env);
  const host = r.str('LINORA_DOCWORKER_HOST', '127.0.0.1');
  const metricsPort = r.int('LINORA_COMPACTOR_METRICS_PORT', DEFAULT_COMPACTOR_METRICS_PORT, { min: -1, max: 65535 });
  const metricsHost = r.str('LINORA_COMPACTOR_METRICS_HOST', '127.0.0.1');
  const maxBytes = r.int('LINORA_COMPACTOR_MAX_BYTES', 2 * GiB, { min: 64 * MiB });
  const maxJobs = r.int('LINORA_COMPACTOR_MAX_JOBS', 500, { min: 0 });
  const pollMs = r.int('LINORA_COMPACTOR_POLL_MS', 2000, { min: 10 });
  const store = r.oneOf<SnapshotStoreKind>('LINORA_SNAPSHOT_STORE', ['blob', 'pg'], 'blob');
  const minNodes = r.int('LINORA_COMPACTOR_MIN_NODES', 0, { min: 0 });
  const tailOps = r.int('LINORA_COMPACTOR_TAIL_OPS', 20_000, { min: 1 });
  const tailBytes = r.int('LINORA_COMPACTOR_TAIL_BYTES', 4 * MiB, { min: 1 });
  const tailAgeS = r.int('LINORA_COMPACTOR_TAIL_AGE_S', 600, { min: 0 });
  const deleteMinNodes = r.int('LINORA_COMPACTOR_DELETE_MIN_NODES', DELETE_RULE.minNodes, { min: 0 });
  const deleteQuietS = r.int('LINORA_COMPACTOR_DELETE_QUIET_S', DELETE_RULE.quietS, { min: 0 });
  const deleteIntervalS = r.int('LINORA_COMPACTOR_DELETE_INTERVAL_S', DELETE_RULE.intervalS, { min: 0 });
  const deleteIntervalUsPerNode = r.int('LINORA_COMPACTOR_DELETE_INTERVAL_US_PER_NODE', DELETE_RULE.intervalUsPerNode, { min: 0 });
  const leaseS = r.int('LINORA_COMPACTOR_LEASE_S', 120, { min: 5 });
  const cleanupMs = r.int('LINORA_COMPACTOR_CLEANUP_MS', 10 * 60_000, { min: 1000 });
  const workerId = r.str('LINORA_COMPACTOR_ID', `compactor-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  r.done();
  return { server, host, metricsPort, metricsHost, maxBytes, maxJobs, pollMs, store, minNodes, tailOps, tailBytes, tailAgeS, deleteMinNodes, deleteQuietS, deleteIntervalS, deleteIntervalUsPerNode, leaseS, cleanupMs, workerId };
}
