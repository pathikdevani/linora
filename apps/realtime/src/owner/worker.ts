// Room-owner worker thread entry. Postgres: one dedicated commit connection (COPY, pages updates, clientId
// blocks) and two read lanes of one connection each (ADR 0205): fast (room loads, dedupe reads, catch-up tails)
// and slow (structural index loads), so reads never delay commits and subscribes never wait for index loads.
import { parentPort, workerData } from 'node:worker_threads';
import { createBlobStore, createLogger, createPool, type BlobConfig, type LogLevel } from '@linorahq/server-common';
import { Owner, type OwnerInit } from './owner.ts';
import { Store } from './store.ts';

export type OwnerControl = { t: 'flush' } | { t: 'shutdown' } | { t: 'stall'; ms: number };

const init = workerData as OwnerInit & { logLevel: LogLevel; databaseUrl: string; blob: BlobConfig; indexBudget?: number; ringBudget?: number; maxStructureBytes?: number; testHooks?: boolean };
const log = createLogger({ name: 'realtime.owner', level: init.logLevel, base: { thread: `owner${init.index}` } });
const commitSql = createPool({ url: init.databaseUrl, name: `realtime.owner${init.index}.commit`, max: 1, log });
const fastSql = createPool({ url: init.databaseUrl, name: `realtime.owner${init.index}.read`, max: 1, log });
const slowSql = createPool({ url: init.databaseUrl, name: `realtime.owner${init.index}.index`, max: 1, log });
const store = new Store(fastSql, slowSql, commitSql, createBlobStore(init.blob), { maxStructureBytes: init.maxStructureBytes });
const owner = new Owner(init, store, commitSql, log, { indexBytes: init.indexBudget, ringBytes: init.ringBudget });

try {
  await commitSql`select 1`;
  owner.start();
  parentPort!.postMessage({ t: 'ready' });
} catch (err) {
  log.error('owner failed to start', { err });
  parentPort!.postMessage({ t: 'error', message: (err as Error).message });
}

parentPort!.on('message', async (m: OwnerControl | { t: 'gc' }) => {
  if (m.t === 'gc') (globalThis as { gc?: () => void }).gc?.();
  else if (m.t === 'stall') {
    // test hook only (overload tests): block this thread's event loop like a saturated owner
    if (!init.testHooks) return;
    const until = performance.now() + m.ms;
    while (performance.now() < until);
  } else if (m.t === 'flush') {
    await owner.flush();
    parentPort!.postMessage({ t: 'flushed' });
  } else if (m.t === 'shutdown') {
    await owner.stop();
    await Promise.allSettled([commitSql.end({ timeout: 5 }), fastSql.end({ timeout: 5 }), slowSql.end({ timeout: 5 })]);
    parentPort!.postMessage({ t: 'shutdown' });
    setImmediate(() => process.exit(0)); // ends this thread only
  }
});
