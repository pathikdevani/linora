// Load-test smoke (CONTRIBUTING: realtime hot-path changes): 1,000 clients for ~1 minute with the ADR 0020 mix
// (the stress profile: it exercises more validation and fan-out per client than the realistic default),
// validation ns/op from the server's metrics, verdict checks, latency. Uses the realtime server already running
// on 8788/9464 (`npm run dev:realtime`, database from .env) when there is one, else starts one locally against a
// fresh database. Any run.ts option works here too: `node tools/loadtest/smoke.ts --clients 2000 --server docker`.
import { main } from './run.ts';

main(process.argv.slice(2), { clients: '1000', profile: 'adr0020', server: 'auto', warmup: '5', duration: '20', post: '15', 'ramp-rate': '1000', label: 'smoke' }).then(
  () => process.exit(0),
  (err) => {
    process.stderr.write(`smoke failed: ${(err as Error).stack ?? err}\n`);
    process.exit(1);
  },
);
