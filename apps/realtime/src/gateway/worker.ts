// Gateway worker thread entry. Control messages from the main thread (rare): auth/file events, credential
// re-check requests (SR-04) and test hooks. The drain phases travel through shared memory (msgs.ts, ADR 0205).
import { parentPort, workerData } from 'node:worker_threads';
import { createLogger, parseAuthEvent, parseFileEvent, type LogLevel } from '@linorahq/server-common';
import { Gateway, type GatewayInit } from './gateway.ts';

export type GatewayControl =
  | { t: 'auth'; payload: string; atS: number; recheck: boolean }
  | { t: 'file'; payload: string }
  | { t: 'creds'; id: number }
  | { t: 'stall'; ms: number }
  | { t: 'stall-upgrade'; ms: number };

const init = workerData as GatewayInit & { logLevel: LogLevel; testHooks?: boolean };
const log = createLogger({ name: 'realtime.gateway', level: init.logLevel, base: { thread: `gw${init.index}` } });
const gw = new Gateway(init, log);

try {
  const port = await gw.listen();
  parentPort!.postMessage({ t: 'listening', port });
} catch (err) {
  log.error('gateway failed to start', { err });
  parentPort!.postMessage({ t: 'error', message: (err as Error).message });
}

parentPort!.on('message', (m: GatewayControl | { t: 'gc' }) => {
  switch (m.t) {
    case 'gc':
      (globalThis as { gc?: () => void }).gc?.();
      break;
    case 'auth': {
      const e = parseAuthEvent(m.payload);
      if (e) gw.applyAuth(e, m.atS, m.recheck);
      break;
    }
    case 'file': {
      const e = parseFileEvent(m.payload);
      if (e) gw.applyFileEvent(e);
      break;
    }
    case 'creds':
      parentPort!.postMessage({ t: 'creds', id: m.id, list: gw.credentials() });
      break;
    case 'stall-upgrade':
      // test hook only: the next upgrade handler blocks (a drain must never terminate the thread inside it)
      if (init.testHooks) gw.stallNextUpgradeMs = m.ms;
      break;
    case 'stall': {
      // test hook only: block this thread's event loop like a saturated gateway
      if (!init.testHooks) break;
      const until = performance.now() + m.ms;
      while (performance.now() < until);
      break;
    }
  }
});
