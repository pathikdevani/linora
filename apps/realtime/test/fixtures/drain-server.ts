// Child process for the drain-under-load test: a realtime instance with test hooks. Prints {"port": n} when
// listening. stdin "stall": the gateway blocks inside its next upgrade handler for STALL_MS; "drain": graceful
// close, then exit 0. A native abort (uWS std::terminate) ends the process with a signal instead.
import { createInterface } from 'node:readline';
import { createLogger, parseTokenKeys } from '@linorahq/server-common';
import { startRealtime } from '../../src/supervisor.ts';

const keys = process.env.LINORA_TOKEN_KEYS!;
const server = await startRealtime(
  {
    server: { nodeEnv: 'test', logLevel: 'error', databaseUrl: process.env.DATABASE_URL!, tokenKeys: parseTokenKeys(keys), blobDir: '.data/blobs', blob: { kind: 'local', dir: '.data/blobs' } },
    tokenKeys: keys,
    host: '127.0.0.1',
    port: 0,
    metricsPort: -1,
    metricsHost: '127.0.0.1',
    gateways: 1,
    owners: 2,
    maxConnPerIp: 0,
    trustedProxies: [],
    ringBytes: 1 << 20,
    recheckS: 0,
  },
  { log: createLogger({ name: 'realtime', level: 'error' }), listen: false, testHooks: true },
);
process.stdout.write(JSON.stringify({ port: server.port }) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const cmd = line.trim();
  if (cmd === 'stall') {
    server.stall('upgrade', 0, Number(process.env.STALL_MS ?? 7000));
    process.stdout.write(JSON.stringify({ stalled: true }) + '\n');
  } else if (cmd === 'drain') {
    const t0 = Date.now();
    void server.close().then(() => {
      process.stdout.write(JSON.stringify({ drained: Date.now() - t0 }) + '\n');
      process.exit(0);
    });
  }
});
