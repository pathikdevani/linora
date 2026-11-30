// Main thread of the realtime process (ADR 0020): creates the SAB rings, spawns room owners and gateways,
// listens for linora_auth / linora_file notifications and fans them out, re-checks open sockets' access (SR-04), serves
// /metrics, and drains on shutdown through a shared-memory control word (ADR 0205).

import { createServer, type Server } from 'node:http';
import { Worker } from 'node:worker_threads';
import { AUTH_CHANNEL, FILE_CHANNEL, MetricsRegistry, createLogger, createPool, encodeAuthEvent, registerProcessMetrics, type Logger, type Sql } from '@linorahq/server-common';
import { ConnCaps } from './auth.ts';
import type { RealtimeConfig } from './config.ts';
import { CTL_CLOSE_ALL, CTL_SHUTDOWN, CTL_STOP_ACCEPTING, controlBuffer } from './msgs.ts';
import { recheckAccess } from './recheck.ts';
import { createRing, RingReader } from './ring.ts';
import { GATEWAY_STATS, OWNER_STATS, Stats, registerThreadStats } from './stats.ts';
import type { CredTuple } from './gateway/gateway.ts';
import type { GatewayControl } from './gateway/worker.ts';

export interface RealtimeOptions {
  log?: Logger;
  /** LISTEN on linora_auth / linora_file (default true). */
  listen?: boolean;
  /** Per-owner budget overrides (tests). */
  indexBudget?: number;
  ringBudget?: number;
  /** Structure-section inflation cap override (tests; SR-16). */
  maxStructureBytes?: number;
  /** Enables test-only control messages (thread stalls). */
  testHooks?: boolean;
}

/** Drain phase timeouts: generous, because a gateway is never terminated while it may be inside a uWS handler. */
const DRAIN_STOP_MS = 30_000;
const DRAIN_CLOSE_MS = 30_000;
const DRAIN_SHUTDOWN_MS = 15_000;

export interface RealtimeServer {
  readonly port: number;
  readonly metricsPort: number;
  readonly gatewayStats: SharedArrayBuffer[];
  readonly ownerStats: SharedArrayBuffer[];
  metrics(): string;
  /** Delivers a linora_auth payload as if it came from Postgres (tests, tooling). */
  authEvent(payload: string): void;
  fileEvent(payload: string): void;
  /** Re-checks every open socket's access now (SR-04); resolves with the events applied. */
  recheck(): Promise<number>;
  /** Test hook (testHooks only): blocks a thread's event loop for `ms` ('upgrade': inside the next upgrade handler). */
  stall(thread: 'owner' | 'gateway' | 'upgrade', index: number, ms: number): void;
  /** Graceful drain: stop accepting, commit, send going_away, close, stop threads. */
  close(): Promise<void>;
}

type Msg = { t: string; [k: string]: unknown };

function waitFor(w: Worker, t: string, timeoutMs = 30_000): Promise<Msg> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`worker did not answer "${t}" within ${timeoutMs} ms`));
    }, timeoutMs);
    const onMsg = (m: Msg) => {
      if (m.t === t) {
        cleanup();
        resolve(m);
      } else if (m.t === 'error') {
        cleanup();
        reject(new Error(String(m.message)));
      }
    };
    const onExit = (code: number) => {
      cleanup();
      reject(new Error(`worker exited with code ${code} while waiting for "${t}"`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      w.off('message', onMsg);
      w.off('exit', onExit);
    };
    w.on('message', onMsg);
    w.on('exit', onExit);
  });
}

export async function startRealtime(cfg: RealtimeConfig, opts: RealtimeOptions = {}): Promise<RealtimeServer> {
  const log = opts.log ?? createLogger({ name: 'realtime', level: cfg.server.logLevel });
  const G = cfg.gateways;
  const O = cfg.owners;
  const g2o: SharedArrayBuffer[][] = [];
  const o2g: SharedArrayBuffer[][] = [];
  for (let g = 0; g < G; g++) {
    g2o[g] = [];
    for (let o = 0; o < O; o++) g2o[g][o] = createRing(cfg.ringBytes);
  }
  for (let o = 0; o < O; o++) {
    o2g[o] = [];
    for (let g = 0; g < G; g++) o2g[o][g] = createRing(cfg.ringBytes);
  }
  const gatewayStats = Array.from({ length: G }, () => Stats.buffer(GATEWAY_STATS));
  const ownerStats = Array.from({ length: O }, () => Stats.buffer(OWNER_STATS));
  const caps = ConnCaps.buffer();
  const control = controlBuffer(G);
  const ctl = new Int32Array(control);
  const registry = new MetricsRegistry();
  registerProcessMetrics(registry);
  const cpuUser = registry.counter('process_cpu_user_seconds_total', 'User CPU time of the whole process (all threads), seconds.');
  const cpuSys = registry.counter('process_cpu_system_seconds_total', 'System (kernel) CPU time of the whole process (all threads), seconds.');
  Object.defineProperty(cpuUser, 'value', { get: () => process.cpuUsage().user / 1e6 });
  Object.defineProperty(cpuSys, 'value', { get: () => process.cpuUsage().system / 1e6 });
  for (let g = 0; g < G; g++) registerThreadStats(registry, GATEWAY_STATS, gatewayStats[g], `gw${g}`);
  for (let o = 0; o < O; o++) registerThreadStats(registry, OWNER_STATS, ownerStats[o], `owner${o}`);

  const workers: Worker[] = [];
  const owners: Worker[] = [];
  const gateways: Worker[] = [];
  const onWorkerError = (name: string) => (err: Error) => log.error('worker error', { worker: name, err });

  let listenSql: Sql | null = null;
  let metricsServer: Server | null = null;
  const exited = new WeakSet<Worker>();
  let recheckTimer: ReturnType<typeof setInterval> | null = null;
  /** Stops every thread; `drained` is false when startup failed (no drain ran, owners were never told to stop). */
  const stopAll = async (drained: boolean) => {
    if (recheckTimer) clearInterval(recheckTimer);
    // Threads exit on their own after the shutdown phase. A gateway is terminated only as a last resort, and only
    // once it reported every socket closed: terminating a gateway that still has uWS sockets open (inside an upgrade
    // handler, or just with its listen socket) aborts the process in the worker teardown ("uv_loop_close() while
    // having open handles"). A drain has set the phase already; after a failed start, set it here, so every gateway
    // closes its sockets and exits. Owners hold no uWS handles, so after a failed start they are terminated at once.
    Atomics.store(ctl, 0, CTL_SHUTDOWN);
    Atomics.notify(ctl, 0);
    const awaited = drained ? workers : gateways;
    const until = Date.now() + 10_000;
    while (Date.now() < until && awaited.some((w) => !exited.has(w))) await new Promise((r) => setTimeout(r, 10));
    await Promise.allSettled(workers.filter((w) => !exited.has(w)).map((w) => w.terminate()));
    await listenSql?.end({ timeout: 2 }).catch(() => {});
    metricsServer?.close();
  };

  try {
    for (let o = 0; o < O; o++) {
      const w = new Worker(new URL('./owner/worker.ts', import.meta.url), {
        name: `owner${o}`,
        workerData: {
          index: o,
          gateways: G,
          owners: O,
          fromGw: g2o.map((row) => row[o]),
          toGw: o2g[o],
          stats: ownerStats[o],
          logLevel: cfg.server.logLevel,
          databaseUrl: cfg.server.databaseUrl,
          blob: cfg.server.blob,
          indexBudget: opts.indexBudget,
          ringBudget: opts.ringBudget,
          maxStructureBytes: opts.maxStructureBytes,
          testHooks: opts.testHooks ?? false,
        },
      });
      w.on('error', onWorkerError(`owner${o}`));
      w.once('exit', () => exited.add(w));
      workers.push(w);
      owners.push(w);
    }
    await Promise.all(owners.map((w) => waitFor(w, 'ready')));

    let port = cfg.port;
    for (let g = 0; g < G; g++) {
      const w = new Worker(new URL('./gateway/worker.ts', import.meta.url), {
        name: `gw${g}`,
        workerData: {
          index: g,
          host: cfg.host,
          port,
          sharePort: g === 0 && port === 0 && G > 1,
          owners: O,
          toOwner: g2o[g],
          fromOwner: o2g.map((row) => row[g]),
          stats: gatewayStats[g],
          caps,
          control,
          maxConnPerIp: cfg.maxConnPerIp,
          trustedProxies: cfg.trustedProxies,
          tokenKeys: cfg.tokenKeys,
          logLevel: cfg.server.logLevel,
          testHooks: opts.testHooks ?? false,
        },
      });
      w.on('error', onWorkerError(`gw${g}`));
      w.once('exit', () => exited.add(w));
      workers.push(w);
      gateways.push(w);
      const m = await waitFor(w, 'listening');
      port = m.port as number; // gateway 0 may have bound an ephemeral port; the rest share it (SO_REUSEPORT)
    }

    const post = (m: GatewayControl) => {
      for (const w of gateways) w.postMessage(m);
    };
    const authEvent = (payload: string) => post({ t: 'auth', payload, atS: Math.floor(Date.now() / 1000), recheck: false });
    const fileEvent = (payload: string) => post({ t: 'file', payload });

    // SR-04: re-validate every open user socket (on LISTEN reconnects, when events may have been lost, and
    // periodically, so a socket never outlives its access by more than LINORA_REALTIME_RECHECK_S)
    let nextReq = 1;
    const credentials = async (): Promise<CredTuple[]> => {
      const id = nextReq++;
      const lists = await Promise.all(
        gateways.map(
          (w) =>
            new Promise<CredTuple[]>((resolve) => {
              const timer = setTimeout(() => {
                w.off('message', on);
                resolve([]);
              }, 10_000);
              const on = (m: Msg) => {
                if (m.t === 'creds' && m.id === id) {
                  clearTimeout(timer);
                  w.off('message', on);
                  resolve(m.list as CredTuple[]);
                }
              };
              w.on('message', on);
              w.postMessage({ t: 'creds', id } satisfies GatewayControl);
            }),
        ),
      );
      return lists.flat();
    };
    let checkSql: Sql | null = null;
    let rechecking: Promise<number> | null = null;
    const recheck = () =>
      (rechecking ??= (async () => {
        try {
          checkSql ??= createPool({ url: cfg.server.databaseUrl, name: 'realtime.recheck', max: 1, log });
          const tuples = await credentials();
          if (!tuples.length) return 0;
          const events = await recheckAccess(checkSql, tuples);
          const atS = Math.floor(Date.now() / 1000);
          for (const e of events) post({ t: 'auth', payload: encodeAuthEvent(e), atS, recheck: true });
          if (events.length) log.info('access re-check', { sockets: tuples.length, events: events.length });
          return events.length;
        } catch (err) {
          log.warn('access re-check failed', { err });
          return 0;
        } finally {
          rechecking = null;
        }
      })());

    if (opts.listen !== false) {
      listenSql = createPool({ url: cfg.server.databaseUrl, name: 'realtime.listen', max: 1, log });
      let listens = 0;
      const onListen = () => {
        // the first call is the initial LISTEN; every later one is a reconnect after which events may be missing
        if (++listens > 2) void recheck();
      };
      await listenSql.listen(AUTH_CHANNEL, authEvent, onListen);
      await listenSql.listen(FILE_CHANNEL, fileEvent, onListen);
    }
    if (cfg.recheckS > 0) recheckTimer = setInterval(() => void recheck(), cfg.recheckS * 1000);

    let metricsPort = -1;
    if (cfg.metricsPort >= 0) {
      metricsServer = createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/metrics') {
          res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' }).end(registry.render());
        } else res.writeHead(404).end();
      });
      metricsPort = await new Promise<number>((resolve, reject) => {
        metricsServer!.once('error', reject);
        metricsServer!.listen(cfg.metricsPort, cfg.metricsHost, () => {
          const a = metricsServer!.address();
          resolve(typeof a === 'object' && a ? a.port : cfg.metricsPort);
        });
      });
    }

    const o2gReaders = o2g.flat().map((s) => new RingReader(s)); // probes only (never drained here)
    /** Sets the drain phase in shared memory; resolves when every live gateway acknowledged it (or on timeout). */
    const phase = async (p: number, timeoutMs: number): Promise<boolean> => {
      Atomics.store(ctl, 0, p);
      Atomics.notify(ctl, 0);
      const until = Date.now() + timeoutMs;
      for (;;) {
        let done = true;
        for (let g = 0; g < G; g++) if (!exited.has(gateways[g]) && Atomics.load(ctl, 1 + g) < p) done = false;
        if (done) return true;
        if (Date.now() >= until) return false;
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    let closing: Promise<void> | null = null;
    const close = () =>
      (closing ??= (async () => {
        try {
          // 1. no new sockets or ops: upgrades see the phase at once, even on a gateway whose loop is busy
          if (!(await phase(CTL_STOP_ACCEPTING, DRAIN_STOP_MS))) log.warn('drain: a gateway did not acknowledge stop-accepting in time; continuing');
          // 2. commit everything accepted
          for (const w of owners) w.postMessage({ t: 'flush' });
          await Promise.all(owners.map((w) => waitFor(w, 'flushed', 30_000).catch((err) => log.error('drain: owner flush failed', { err }))));
          // 3. let ACKs and broadcasts already in the owner->gateway rings reach their sockets
          const until = Date.now() + 2000;
          while (Date.now() < until && o2gReaders.some((r) => r.used > 0)) await new Promise((r) => setTimeout(r, 5));
          // 4. going_away to every socket
          if (!(await phase(CTL_CLOSE_ALL, DRAIN_CLOSE_MS))) log.warn('drain: a gateway did not acknowledge close-all in time; continuing');
          await new Promise((r) => setTimeout(r, 50)); // close frames out
          // 5. threads exit
          await phase(CTL_SHUTDOWN, DRAIN_SHUTDOWN_MS);
          for (const w of owners) w.postMessage({ t: 'shutdown' });
          await Promise.all(owners.map((w) => waitFor(w, 'shutdown', 10_000).catch(() => {})));
        } catch (err) {
          log.error('drain failed', { err });
        } finally {
          await checkSql?.end({ timeout: 2 }).catch(() => {});
          await stopAll(true);
        }
      })());

    // Debug aid for memory measurements (bench/harness.ts): with --expose-gc, SIGUSR2 runs a full GC in every thread.
    if (typeof (globalThis as { gc?: () => void }).gc === 'function') {
      process.on('SIGUSR2', () => {
        (globalThis as { gc?: () => void }).gc!();
        for (const w of workers) w.postMessage({ t: 'gc' });
      });
    }
    log.info('realtime listening', { port, metricsPort, gateways: G, owners: O });
    return {
      port,
      metricsPort,
      gatewayStats,
      ownerStats,
      metrics: () => registry.render(),
      authEvent,
      fileEvent,
      recheck,
      stall: (thread, index, ms) => {
        const w = thread === 'owner' ? owners[index] : gateways[index];
        w?.postMessage({ t: thread === 'upgrade' ? 'stall-upgrade' : 'stall', ms });
      },
      close,
    };
  } catch (err) {
    await stopAll(false);
    throw err;
  }
}
