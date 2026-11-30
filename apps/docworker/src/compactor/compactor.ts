// Compactor process loop (`--mode=compactor`, ADR 0010/0021). One job at a time:
//   claim (lease) -> compactPage -> retention -> release; idle polls every pollMs; cleanup every cleanupMs.
// Memory: pages whose node count is above maxBytes / ESTIMATE_BYTES_PER_NODE are never claimed (large pool);
// the process stops after maxJobs jobs or as soon as RSS exceeds maxBytes, so a supervisor restarts it with
// a fresh heap. Never runs inside the realtime process.

import type { Logger, MetricsRegistry, Sql } from '@linorahq/server-common';
import { MS_BUCKETS } from '@linorahq/server-common';
import type { CompactorConfig } from '../config.ts';
import { Store } from '../store.ts';
import { createBlobStore } from '@linorahq/server-common';
import { runCleanup } from './cleanup.ts';
import { compactPage, CompactAbort, type CompactResult } from './compact.ts';
import { claimPage, claimSpecific, releaseLease, renewLease, SnapshotWriter, DEFAULT_RETENTION, type Retention } from './writes.ts';

/** Peak compaction bytes per node (doc ~60 + raw snapshot ~40 + structure 13 + gzip outputs + slack). */
export const ESTIMATE_BYTES_PER_NODE = 400;
const BASE_BYTES = 128 * 1024 * 1024;

/** Largest page (snapshot node count) a compactor with this LINORA_COMPACTOR_MAX_BYTES claims. */
export function compactorMaxNodes(maxBytes: number): number {
  return Math.max(1, Math.floor((maxBytes - BASE_BYTES) / ESTIMATE_BYTES_PER_NODE));
}

export type StopReason = 'stopped' | 'max_jobs' | 'rss';

export interface CompactorDeps {
  sql: Sql;
  log: Logger;
  metrics?: MetricsRegistry;
  retention?: Retention;
  /** Clock for tests. */
  rss?: () => number;
}

export class Compactor {
  readonly cfg: CompactorConfig;
  readonly store: Store;
  readonly writer: SnapshotWriter;
  private readonly sql: Sql;
  private readonly log: Logger;
  private readonly retention: Retention;
  private readonly rss: () => number;
  private running = false;
  private wake: (() => void) | null = null;
  private lastCleanup = 0;
  jobs = 0;
  private readonly m: {
    jobs: { inc(n?: number): void };
    failures: { inc(n?: number): void };
    ms: { observe(v: number): void };
    ops: { inc(n?: number): void };
    mismatch: { inc(n?: number): void };
  } | null;

  constructor(cfg: CompactorConfig, deps: CompactorDeps) {
    this.cfg = cfg;
    this.sql = deps.sql;
    this.log = deps.log;
    const blobs = createBlobStore(cfg.server.blob);
    this.store = new Store(deps.sql, blobs, cfg.maxBytes);
    this.writer = new SnapshotWriter(deps.sql, blobs, cfg.store);
    this.retention = deps.retention ?? DEFAULT_RETENTION;
    this.rss = deps.rss ?? (() => process.memoryUsage.rss());
    const reg = deps.metrics;
    this.m = reg
      ? {
          jobs: reg.counter('linora_compactor_jobs_total', 'Pages compacted.'),
          failures: reg.counter('linora_compactor_failures_total', 'Compaction jobs that failed or were abandoned.'),
          ms: reg.histogram('linora_compactor_job_ms', 'Compaction job wall time, ms.', [...MS_BUCKETS, 10_000, 30_000]),
          ops: reg.counter('linora_compactor_ops_total', 'Journal ops folded into snapshots.'),
          mismatch: reg.counter('linora_compactor_rules_mismatch_total', 'Journal rows with another DOC_RULES_VERSION (ADR 0019 deploy rule).'),
        }
      : null;
  }

  get maxNodes(): number {
    return compactorMaxNodes(this.cfg.maxBytes);
  }

  /** Compacts one specific page under a lease (tests, room-close hook, admin). */
  async compactNow(pageId: string): Promise<CompactResult | null> {
    if (!(await claimSpecific(this.sql, this.cfg.workerId, pageId, this.cfg.leaseS))) return null;
    return this.runJob(pageId);
  }

  /** Claims and compacts at most one qualifying page. Returns the result, or null when nothing qualified. */
  async runOnce(): Promise<CompactResult | 'idle' | 'skipped'> {
    const pageId = await claimPage(this.sql, this.cfg.workerId, {
      tailOps: this.cfg.tailOps,
      tailBytes: this.cfg.tailBytes,
      tailAgeS: this.cfg.tailAgeS,
      maxNodes: this.maxNodes,
      minNodes: this.cfg.minNodes,
      deleteMinNodes: this.cfg.deleteMinNodes,
      deleteQuietS: this.cfg.deleteQuietS,
      deleteIntervalS: this.cfg.deleteIntervalS,
      deleteIntervalUsPerNode: this.cfg.deleteIntervalUsPerNode,
      leaseS: this.cfg.leaseS,
    });
    if (!pageId) return 'idle';
    return (await this.runJob(pageId)) ?? 'skipped';
  }

  private async runJob(pageId: string): Promise<CompactResult | null> {
    let lost = false;
    const renew = setInterval(() => {
      renewLease(this.sql, this.cfg.workerId, pageId, this.cfg.leaseS).then(
        (ok) => {
          if (!ok) lost = true;
        },
        () => {},
      );
    }, Math.max(1000, (this.cfg.leaseS * 1000) / 3));
    try {
      const res = await compactPage(this.store, this.writer, pageId, {
        keepGoing: () => !lost,
        admit: (meta) => {
          const need = meta.rawBytes * 4 + BASE_BYTES;
          if (need > this.cfg.maxBytes) throw new CompactAbort(`page needs ~${need} bytes, over LINORA_COMPACTOR_MAX_BYTES (large pool)`);
        },
      });
      this.jobs++;
      if (res === null) {
        await this.writer.clearTail(pageId);
        return null;
      }
      const ret = await this.writer.applyRetention(pageId, this.retention);
      this.m?.jobs.inc();
      this.m?.ms.observe(res.ms.total);
      this.m?.ops.inc(res.stats.ops);
      if (res.stats.rulesMismatch) this.m?.mismatch.inc(res.stats.rulesMismatch);
      this.log.info('compacted', {
        pageId,
        fromSeq: res.fromSeq,
        seq: res.seq,
        nodes: res.nodeCount,
        rows: res.stats.rows,
        ops: res.stats.ops,
        rawBytes: res.rawBytes,
        storedBytes: res.storedBytes,
        saved: res.saved,
        ms: Math.round(res.ms.total),
        rssMb: Math.round(this.rss() / 1048576),
        prunedSnapshots: ret.snapshots,
        prunedJournalRows: ret.journalRows,
        gaps: res.stats.gaps || undefined,
        rulesMismatch: res.stats.rulesMismatch || undefined,
      });
      return res;
    } catch (err) {
      this.m?.failures.inc();
      this.log.warn('compaction failed', { pageId, err });
      return null;
    } finally {
      clearInterval(renew);
      await releaseLease(this.sql, this.cfg.workerId, pageId).catch(() => {});
    }
  }

  /** Runs until stop(), maxJobs, or RSS over the cap. */
  async run(): Promise<StopReason> {
    this.running = true;
    while (this.running) {
      if (Date.now() - this.lastCleanup >= this.cfg.cleanupMs) {
        this.lastCleanup = Date.now();
        try {
          const c = await runCleanup(this.sql, this.store.blobs);
          if (c.ran && (c.journalRows || c.snapshots || c.sessions)) this.log.info('cleanup', { ...c });
        } catch (err) {
          this.log.warn('cleanup failed', { err });
        }
      }
      let r: CompactResult | 'idle' | 'skipped';
      try {
        r = await this.runOnce();
      } catch (err) {
        this.log.warn('claim failed', { err });
        r = 'idle';
      }
      if (this.cfg.maxJobs > 0 && this.jobs >= this.cfg.maxJobs) return this.halt('max_jobs');
      if (this.rss() > this.cfg.maxBytes) return this.halt('rss');
      if (r === 'idle' && this.running) await this.sleep(this.cfg.pollMs);
    }
    return 'stopped';
  }

  private halt(reason: StopReason): StopReason {
    this.running = false;
    this.log.info('compactor exiting for a fresh heap', { reason, jobs: this.jobs, rssMb: Math.round(this.rss() / 1048576) });
    return reason;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(t);
        this.wake = null;
        resolve();
      };
    });
  }

  stop(): void {
    this.running = false;
    this.wake?.();
  }
}
