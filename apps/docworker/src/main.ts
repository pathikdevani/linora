// Process entry: `node apps/docworker/src/main.ts --mode=worker|compactor` (npm run dev:docworker /
// dev:compactor). Refuses to start without its secrets (ADR 0023). Worker: query HTTP service on
// LINORA_DOCWORKER_PORT + metrics/health on LINORA_DOCWORKER_METRICS_PORT, RSS fragmentation guard. Compactor: job
// loop with its own memory cap; exits after LINORA_COMPACTOR_MAX_JOBS jobs or when RSS passes the cap (exit
// code 75 = "restart me": the supervisor starts a fresh process). Both drain on SIGTERM/SIGINT.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ConfigError, createLogger, createPool, MetricsRegistry, registerProcessMetrics, type Logger } from '@linorahq/server-common';
import { loadCompactorConfig, loadWorkerConfig } from './config.ts';
import { Compactor } from './compactor/compactor.ts';
import { startWorker } from './worker/server.ts';

/** Exit code asking the supervisor for a fresh process (memory returned to the OS). */
export const EXIT_RESTART = 75;

const modeArg = process.argv.find((a) => a.startsWith('--mode='));
const mode = modeArg ? modeArg.slice('--mode='.length) : 'worker';
const boot = createLogger({ name: mode === 'compactor' ? 'compactor' : 'docworker' });
if (mode !== 'worker' && mode !== 'compactor') {
  boot.error('unknown mode; use --mode=worker or --mode=compactor', { mode });
  process.exit(1);
}

function metricsServer(metrics: MetricsRegistry, host: string, port: number, log: Logger, health: () => boolean): Server | null {
  if (port < 0) return null;
  const srv = createServer((req, res) => {
    if (req.url === '/metrics') res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(metrics.render());
    else if (req.url === '/healthz') res.writeHead(health() ? 200 : 503, { 'content-type': 'text/plain' }).end(health() ? 'ok' : 'draining');
    else res.writeHead(404).end();
  });
  srv.listen(port, host, () => log.info('metrics listening', { port: (srv.address() as AddressInfo).port }));
  return srv;
}

function processMetrics(): MetricsRegistry {
  const metrics = new MetricsRegistry();
  registerProcessMetrics(metrics);
  metrics.gaugeFn('process_cpu_seconds_total', 'User + system CPU time of the process, seconds.', () => {
    const u = process.cpuUsage();
    return (u.user + u.system) / 1e6;
  });
  return metrics;
}

if (mode === 'worker') {
  let cfg;
  try {
    cfg = loadWorkerConfig();
  } catch (err) {
    boot.error(err instanceof ConfigError ? err.message : 'configuration failed', { err: err instanceof ConfigError ? undefined : err });
    process.exit(1);
  }
  const log = createLogger({ name: 'docworker', level: cfg.server.logLevel });
  const metrics = processMetrics();
  const sql = createPool({ url: cfg.server.databaseUrl, name: 'docworker', max: cfg.dbPool, log });
  const worker = await startWorker(cfg, { sql, log, ring: cfg.server.tokenKeys!, metrics });
  log.info('listening', { host: cfg.host, port: worker.port, maxBytes: cfg.maxBytes, realtime: cfg.realtimeUrl || null });
  let stopping = false;
  const ops = metricsServer(metrics, cfg.metricsHost, cfg.metricsPort, log, () => !stopping);
  const stop = async (why: string, code: number) => {
    if (stopping) return;
    stopping = true;
    log.info('docworker draining', { why });
    ops?.close();
    await worker.close();
    await sql.end({ timeout: 5 });
    log.info('docworker stopped');
    process.exit(code);
  };
  // Fragmentation guard (doc-workers.md): the cache cap bounds doc bytes; RSS above 1.5x cap means the heap
  // is fragmented or something leaks. Exit and let the supervisor start a fresh process.
  const guard = setInterval(() => {
    const rss = process.memoryUsage.rss();
    if (rss > cfg.rssLimitBytes) {
      log.warn('RSS over the limit; restarting for a fresh heap', { rss, limit: cfg.rssLimitBytes });
      void stop('rss', EXIT_RESTART);
    }
  }, 5000);
  guard.unref();
  process.on('SIGTERM', () => void stop('SIGTERM', 0));
  process.on('SIGINT', () => void stop('SIGINT', 0));
} else {
  let cfg;
  try {
    cfg = loadCompactorConfig();
  } catch (err) {
    boot.error(err instanceof ConfigError ? err.message : 'configuration failed', { err: err instanceof ConfigError ? undefined : err });
    process.exit(1);
  }
  const log = createLogger({ name: 'compactor', level: cfg.server.logLevel });
  const metrics = processMetrics();
  // One connection per compactor (ADR 0010) plus one for lease renewals while a job streams the journal.
  const sql = createPool({ url: cfg.server.databaseUrl, name: 'compactor', max: 2, log });
  const compactor = new Compactor(cfg, { sql, log, metrics });
  let stopping = false;
  const ops = metricsServer(metrics, cfg.metricsHost, cfg.metricsPort, log, () => !stopping);
  log.info('compactor started', { worker: cfg.workerId, maxBytes: cfg.maxBytes, maxNodes: compactor.maxNodes, store: cfg.store });
  const onSignal = (sig: string) => {
    log.info('compactor stopping after the current job', { sig });
    stopping = true;
    compactor.stop();
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
  const reason = await compactor.run();
  stopping = true;
  ops?.close();
  await sql.end({ timeout: 5 });
  process.exit(reason === 'stopped' ? 0 : EXIT_RESTART);
}
