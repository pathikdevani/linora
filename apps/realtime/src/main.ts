// Process entry for `npm run dev:realtime` and production: loads config (refuses to start without secrets),
// starts the supervisor, drains on SIGTERM/SIGINT (docs/architecture/realtime.md#revocation-and-drain).
import { ConfigError, createLogger } from '@linorahq/server-common';
import { loadRealtimeConfig } from './config.ts';
import { startRealtime } from './supervisor.ts';

const boot = createLogger({ name: 'realtime' });
let cfg;
try {
  cfg = loadRealtimeConfig();
} catch (err) {
  boot.error('realtime refused to start', { problems: err instanceof ConfigError ? err.problems : String(err) });
  process.exit(1);
}
const log = createLogger({ name: 'realtime', level: cfg.server.logLevel });
const server = await startRealtime(cfg, { log });

let stopping = false;
const stop = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  log.info('draining', { signal });
  await server.close();
  log.info('stopped');
  process.exit(0);
};
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
