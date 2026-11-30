// createApi: wires the App (pool, caches, limiters, realtime link, doc-worker client) and a node:http
// server around the router. Stateless: any number of replicas behind the LB (docs/architecture/api.md).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { MAX_MESSAGE_BYTES } from '@linorahq/shared';
import { createBlobStore, createLogger, createPool, MetricsRegistry, type BlobStore, type Logger, type Sql } from '@linorahq/server-common';
import type { ApiConfig } from './config.ts';
import { Access } from './access.ts';
import { Credentials } from './auth/credentials.ts';
import { PasswordHasher, type Argon2Params } from './auth/password.ts';
import { LoginFailures } from './audit.ts';
import { STREAMED, type App, type EmptySnapshot } from './context.ts';
import { emptyPageSnapshot, emptyPageStructure } from './doc-interop.ts';
import { listenAuth } from './events.ts';
import { ByteBudget, HttpError, clientIp } from './http.ts';
import { InflightGate, RateLimiter, RateSync } from './ratelimit.ts';
import { WsRealtimeLink, type RealtimeLink } from './content/realtime-link.ts';
import { HttpDocWorkers, type DocWorkerClient } from './queries/docworker.ts';
import { compileRoutes, matchRoute, newCtx, runRoute } from './router.ts';

export interface ApiDeps {
  /** Shared pool (tests); otherwise one is created from DATABASE_URL and closed with the service. */
  sql?: Sql;
  log?: Logger;
  metrics?: MetricsRegistry;
  realtime?: RealtimeLink;
  /** Override the doc-worker client (tests); default: HttpDocWorkers when LINORA_DOCWORKER_URLS is set. */
  docworkers?: DocWorkerClient | null;
  /** Override the blob store (tests); default from LINORA_BLOB_STORE. */
  blobs?: BlobStore;
  /** Test-only: cheaper argon2 parameters. Production always uses ARGON2_PARAMS. */
  argon2?: Argon2Params;
}

export interface ApiService {
  app: App;
  server: Server;
  listen(port?: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-site',
};
const CORS_EXPOSE = 'X-CSRF-Token, X-Linora-Seq, ETag, Retry-After';
const CORS_ALLOW_HEADERS = 'Content-Type, X-CSRF-Token, Authorization, If-None-Match, X-Linora-Client-Grant, X-Linora-Client-Seq';
/**
 * After a 413, a declared body up to this size is read and discarded (no buffering) so the client sees the
 * response instead of a connection reset; anything larger or undeclared closes the connection.
 */
const DRAIN_MAX_BYTES = 2 * MAX_MESSAGE_BYTES;

function buildEmptySnapshot(): EmptySnapshot {
  const raw = emptyPageSnapshot();
  return { raw, gz: gzipSync(raw, { level: 9 }), structGz: gzipSync(emptyPageStructure(), { level: 9 }), hash: createHash('sha256').update(raw).digest() };
}

export async function createApi(cfg: ApiConfig, deps: ApiDeps = {}): Promise<ApiService> {
  const log = deps.log ?? createLogger({ name: 'api', level: cfg.server.logLevel });
  const ownPool = !deps.sql;
  const sql = deps.sql ?? createPool({ url: cfg.server.databaseUrl, name: 'api', max: cfg.dbPoolMax, statementTimeoutMs: 10_000, log });
  const metrics = deps.metrics ?? new MetricsRegistry();
  const onBgError = (err: unknown) => log.error('background write failed', { err });
  const creds = new Credentials(sql, cfg.cacheTtlMs, cfg.cacheMax, onBgError);
  const access = new Access(sql, cfg.cacheTtlMs, cfg.cacheMax);
  const realtime = deps.realtime ?? new WsRealtimeLink({ url: cfg.realtimeInternalUrl, ring: cfg.tokenKeys, log });
  const docworkers = deps.docworkers !== undefined
    ? deps.docworkers
    : cfg.docworkerUrls.length
      ? new HttpDocWorkers({ urls: cfg.docworkerUrls, largeUrls: cfg.docworkerLargeUrls, largePageBytes: cfg.largePageBytes }, cfg.tokenKeys)
      : null;
  const app: App = {
    cfg,
    sql,
    log,
    metrics,
    creds,
    access,
    hasher: new PasswordHasher({ concurrency: cfg.argon2Concurrency, maxQueue: cfg.argon2Queue, params: deps.argon2 }),
    limits: {
      ip: new RateLimiter(cfg.rate.ip, 100_000, 'ip'),
      user: new RateLimiter(cfg.rate.user, 100_000, 'user'),
      token: new RateLimiter(cfg.rate.token, 100_000, 'pat'),
      authIp: new RateLimiter(cfg.rate.authIp, 100_000, 'auth'),
      loginFail: new RateLimiter(cfg.rate.loginFail, 100_000, 'loginfail', true),
      loginFailEmail: new RateLimiter(cfg.rate.loginFailEmail, 100_000, 'loginfail-email', true),
      search: new RateLimiter(cfg.rate.search, 100_000, 'search'),
      memberLookup: new RateLimiter(cfg.rate.memberLookup, 100_000, 'member-lookup'),
    },
    rateSync: null,
    searchGate: new InflightGate(),
    loginFailures: new LoginFailures(sql, log),
    bodyBudget: new ByteBudget(cfg.bodyBudgetBytes),
    realtime,
    docworkers,
    emptySnapshot: buildEmptySnapshot(),
    blobs: deps.blobs ?? createBlobStore(cfg.server.blob),
  };

  const table = compileRoutes(app);
  const responses = {
    ok: metrics.counter('linora_api_responses_total', 'Responses by status class.', { class: '2xx' }),
    client: metrics.counter('linora_api_responses_total', 'Responses by status class.', { class: '4xx' }),
    server: metrics.counter('linora_api_responses_total', 'Responses by status class.', { class: '5xx' }),
  };
  metrics.gaugeFn('linora_api_realtime_links', 'Pooled internal realtime connections.', () => realtime.size);
  metrics.gaugeFn('linora_api_body_budget_bytes', 'Request body bytes buffered right now.', () => app.bodyBudget.inUse);
  if (docworkers instanceof HttpDocWorkers) {
    metrics.gaugeFn('linora_api_docworker_large_routed_total', 'Queries sent to the large-memory doc-worker pool (ADR 0706).', () => docworkers.largeRouted);
    metrics.gaugeFn('linora_api_docworker_large_retried_total', 'Queries retried on the large pool after a regular worker refused the page.', () => docworkers.largeRetried);
  }
  const hsts = cfg.server.nodeEnv === 'production';

  function baseHeaders(req: IncomingMessage): Record<string, string | string[]> {
    const h: Record<string, string | string[]> = { ...SECURITY_HEADERS };
    if (hsts) h['strict-transport-security'] = 'max-age=63072000; includeSubDomains';
    const origin = req.headers.origin;
    if (origin && cfg.allowedOrigins.has(origin)) {
      h['access-control-allow-origin'] = origin;
      h['access-control-allow-credentials'] = 'true';
      h['access-control-expose-headers'] = CORS_EXPOSE;
      h.vary = 'Origin';
    }
    return h;
  }

  function sendJson(res: ServerResponse, status: number, headers: Record<string, string | string[]>, body: unknown): void {
    const json = body === undefined ? '' : JSON.stringify(body);
    headers['content-type'] = 'application/json; charset=utf-8';
    headers['cache-control'] ??= 'no-store';
    headers['content-length'] = String(Buffer.byteLength(json));
    res.writeHead(status, headers);
    res.end(json);
  }

  function sendError(req: IncomingMessage, res: ServerResponse, headers: Record<string, string | string[]>, err: unknown, route: string): number {
    if (res.headersSent) {
      if (!(err instanceof HttpError)) log.error('error after response started', { route, err });
      res.destroy();
      return 500;
    }
    if (err instanceof HttpError) {
      if (err.headers) Object.assign(headers, err.headers);
      if (err.status === 413) {
        const declared = Number(req.headers['content-length']);
        if (!(declared > 0 && declared <= DRAIN_MAX_BYTES) || req.readableEnded) headers.connection = 'close';
      }
      sendJson(res, err.status, headers, err.fields ? { error: err.code, message: err.message, fields: err.fields } : { error: err.code, message: err.message });
      return err.status;
    }
    log.error('unhandled error', { route, err });
    sendJson(res, 500, headers, { error: 'internal', message: 'internal error' });
    return 500;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const t0 = performance.now();
    const now = Date.now();
    const headers = baseHeaders(req);
    const url = req.url ?? '/';
    const qi = url.indexOf('?');
    const path = qi < 0 ? url : url.slice(0, qi);
    const method = req.method ?? 'GET';
    if (method === 'OPTIONS') {
      if (headers['access-control-allow-origin']) {
        headers['access-control-allow-methods'] = 'GET, POST, PATCH, DELETE';
        headers['access-control-allow-headers'] = CORS_ALLOW_HEADERS;
        headers['access-control-max-age'] = '600';
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }
    const m = matchRoute(table, method, path);
    let status = 200;
    if (!m) {
      status = sendError(req, res, headers, new HttpError(404, 'not_found', 'no such route'), 'unmatched');
      responses.client.inc();
      return;
    }
    const ctx = newCtx(app, req, res, m.route, m.params, qi < 0 ? '' : url.slice(qi + 1), now);
    ctx.headers = headers;
    try {
      const wait = app.limits.ip.take(ctx.ipKey, now);
      if (wait > 0) throw new HttpError(429, 'rate_limited', 'too many requests', undefined, { 'retry-after': String(Math.ceil(wait)) });
      const out = await runRoute(app, ctx, m.route);
      if (out === STREAMED || res.headersSent) status = res.statusCode;
      else if (out === undefined) {
        status = 204;
        res.writeHead(204, headers);
        res.end();
      } else sendJson(res, 200, headers, out);
    } catch (err) {
      status = sendError(req, res, headers, err, m.route.name);
    }
    m.route.histogram?.observe(performance.now() - t0);
    (status < 400 ? responses.ok : status < 500 ? responses.client : responses.server).inc();
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000, keepAliveTimeout: 5_000, maxHeaderSize: 16 * 1024 }, (req, res) => {
    handle(req, res).catch((err) => {
      log.error('request handler crashed', { err, ip: clientIp(req, cfg.trustedProxies) });
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    });
  });

  if (cfg.rateStore === 'pg') {
    app.rateSync = new RateSync(sql, Object.values(app.limits), cfg.rateSyncMs, log);
    app.rateSync.start();
    const rs = app.rateSync.stats;
    metrics.gaugeFn('linora_api_rate_sync_ticks_total', 'Global rate-limit syncs (ADR 0306).', () => rs.ticks);
    metrics.gaugeFn('linora_api_rate_sync_rows_total', 'Buckets sent in global rate-limit syncs.', () => rs.rows);
    metrics.gaugeFn('linora_api_rate_sync_errors_total', 'Failed rate-limit syncs (limits fall back to per replica).', () => rs.errors);
    metrics.gaugeFn('linora_api_rate_sync_last_ms', 'Duration of the last rate-limit sync, ms.', () => rs.lastMs);
  }
  metrics.gaugeFn('linora_api_rate_refused_new_total', 'New rate-limit keys refused because the bucket maps were full (SR-10).', () => {
    let n = 0;
    for (const l of Object.values(app.limits)) n += l.refusedNew;
    return n;
  });

  const unlisten = await listenAuth(sql, creds, access, log);
  const timers = [
    setInterval(() => creds.flushPatUsage().catch(onBgError), 30_000),
    setInterval(() => app.loginFailures.flush(Date.now()).catch(onBgError), 60_000),
    setInterval(() => {
      const t = Date.now();
      for (const l of Object.values(app.limits)) l.sweep(t);
    }, 60_000),
  ];
  for (const t of timers) t.unref();

  return {
    app,
    server,
    listen(port = cfg.port, host = cfg.host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve((server.address() as AddressInfo).port);
        });
      });
    },
    async close() {
      for (const t of timers) clearInterval(t);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
        setTimeout(() => server.closeAllConnections(), 5_000).unref();
      });
      await realtime.close();
      await app.rateSync?.stop();
      await unlisten().catch(onBgError);
      await creds.flushPatUsage().catch(onBgError);
      await app.loginFailures.flush(Infinity);
      if (ownPool) await sql.end({ timeout: 5 });
    },
  };
}
