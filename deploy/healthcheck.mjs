#!/usr/bin/env node
// deploy/healthcheck.mjs <api|realtime|docworker|compactor|mcp>: Docker HEALTHCHECK for the distroless server
// images (no shell, no wget). Exit 0 when the tier's /healthz answers 200 within 2 s, else 1. Ports follow
// the same env vars and defaults as the servers. Orchestrators with HTTP probes (Kubernetes, ECS, Nomad)
// should probe the same URLs directly instead (docs/ops/deploy.md#health-and-readiness).
import { get } from 'node:http';

const PORTS = {
  api: ['LINORA_API_METRICS_PORT', 9465],
  realtime: ['LINORA_REALTIME_PORT', 8788], // public port: 503 while draining
  docworker: ['LINORA_DOCWORKER_METRICS_PORT', 9466],
  compactor: ['LINORA_COMPACTOR_METRICS_PORT', 9467],
  mcp: ['LINORA_MCP_PORT', 8789],
};
const tier = PORTS[process.argv[2]];
if (!tier) {
  process.stderr.write(`usage: healthcheck.mjs <${Object.keys(PORTS).join('|')}>\n`);
  process.exit(2);
}
const port = Number(process.env[tier[0]] || tier[1]);
const req = get({ host: '127.0.0.1', port, path: '/healthz', timeout: 2000 }, (res) => {
  res.resume();
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('timeout', () => req.destroy(new Error('timeout')));
req.on('error', () => process.exit(1));
