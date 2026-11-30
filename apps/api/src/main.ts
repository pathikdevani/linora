// Process entry for `npm run dev:api` and production. Refuses to start without its secrets (ADR 0023),
// serves /v1 on LINORA_API_PORT and Prometheus metrics + health on LINORA_API_METRICS_PORT (private network),
// and drains on SIGTERM/SIGINT.
import { createServer } from 'node:http';
import { ConfigError, createLogger, envReader, MetricsRegistry, registerProcessMetrics } from '@linorahq/server-common';
import { loadApiConfig } from './config.ts';
import { createApi } from './server.ts';

const boot = createLogger({ name: 'api' });
let cfg;
try {
  cfg = loadApiConfig();
} catch (err) {
  boot.error(err instanceof ConfigError ? err.message : 'configuration failed', { err: err instanceof ConfigError ? undefined : err });
  process.exit(1);
}
const env = envReader();
const metricsPort = env.int('LINORA_API_METRICS_PORT', 9465, { min: 0, max: 65535 });
// SR-18: metrics and health stay on loopback unless deploy names the private interface explicitly.
const metricsHost = env.str('LINORA_API_METRICS_HOST', '127.0.0.1');
env.done();

const log = createLogger({ name: 'api', level: cfg.server.logLevel });
const metrics = new MetricsRegistry();
registerProcessMetrics(metrics);
metrics.gaugeFn('process_cpu_seconds_total', 'User + system CPU time of the process, seconds.', () => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1e6;
});
const api = await createApi(cfg, { log, metrics });
const port = await api.listen();
log.info('api listening', { host: cfg.host, port, realtime: cfg.realtimeInternalUrl, docworkers: cfg.docworkerUrls.length });
// SR-17: the effective security settings, so a missing NODE_ENV or a dev default is visible in production logs.
log.info('api security settings', {
  nodeEnv: cfg.server.nodeEnv,
  cookieSecure: cfg.cookieSecure,
  hsts: cfg.server.nodeEnv === 'production',
  allowedOrigins: [...cfg.allowedOrigins],
  insecureCookieHosts: [...cfg.insecureCookieHosts],
  realtimeSameOrigin: cfg.realtimeUrlByOrigin.size > 0,
  trustedProxies: cfg.trustedProxies !== null,
  rateStore: cfg.rateStore,
  signup: cfg.signup,
  tokenPurposes: Object.keys(cfg.tokenKeys.purposes),
  metricsHost,
});
if (cfg.server.nodeEnv === 'production' && !cfg.cookieSecure) log.warn('LINORA_COOKIE_SECURE=false in production: session cookies are sent over plain HTTP');
if (cfg.cookieSecure && cfg.insecureCookieHosts.size) log.warn('LINORA_COOKIE_INSECURE_ORIGINS: these hosts get session cookies without Secure over plain HTTP; anyone on that network can read them (ADR 0905)', { hosts: [...cfg.insecureCookieHosts] });

const ops = createServer((req, res) => {
  if (req.url === '/metrics') {
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(metrics.render());
  } else if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
  } else res.writeHead(404).end();
});
if (metricsPort > 0) ops.listen(metricsPort, metricsHost, () => log.info('api metrics listening', { host: metricsHost, port: metricsPort }));

let stopping = false;
async function stop(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info('api draining', { signal });
  ops.close();
  await api.close();
  log.info('api stopped');
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
