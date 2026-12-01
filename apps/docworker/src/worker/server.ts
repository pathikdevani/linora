// Doc-worker HTTP service (`--mode=worker`): the query routes the API proxies to it (ADR 0304), on a private
// interface. Pipeline per request:
//   route match -> service token (svc === 'api', fid === path fileId) -> ids -> body/query + schema ->
//   page from the LRU (load on miss) -> freshness (live follower, journal catch-up, minSeq wait) -> handler.
// Responses carry X-Linora-Seq. Errors use the ApiError shape so the API can stream them back unchanged.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MS_BUCKETS, PAGE_TOO_LARGE_HEADER, createBlobStore, verifyToken, type Histogram, type Logger, type MetricsRegistry, type Sql, type TokenKeyring } from '@linorahq/server-common';
import { API, SNAPSHOT_SEQ_HEADER, validate, type ApiRoute, type TSchema } from '@linorahq/shared';
import type { WorkerConfig } from '../config.ts';
import { changes, getNodes, outline, QueryError, searchNodes, summary } from '../queries/handlers.ts';
import { enableLinearRegexFallback } from '../queries/regex.ts';
import { render } from '../queries/render.ts';
import { Rasterizer } from '../queries/rasterizer.ts';
import { Store } from '../store.ts';
import { PageCache, PageNotFound, PageTooLarge } from './cache.ts';
import { guarded, QueryTimeout } from './guard.ts';
import { RealtimeFollower } from './follow.ts';
import type { CachedPage } from './page.ts';

type QueryRoute = 'summary' | 'outline' | 'getNodes' | 'searchNodes' | 'changes' | 'render';

const ROUTE_RE = /^\/v1\/files\/([^/]+)\/pages\/([^/]+)\/(summary|outline|nodes\/get|nodes\/search|changes|render)$/;
const SUFFIX: Record<string, QueryRoute> = { summary: 'summary', outline: 'outline', 'nodes/get': 'getNodes', 'nodes/search': 'searchNodes', changes: 'changes', render: 'render' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Body caps (the API applies the same: getNodes 512 KiB, default 16 KiB). */
const BODY_LIMIT: Partial<Record<QueryRoute, number>> = { getNodes: 512 * 1024, searchNodes: 16 * 1024 };
/** A non-live page is caught up from the journal at most this often per page (follower down or disabled). */
export const CATCHUP_INTERVAL_MS = 250;

export interface WorkerDeps {
  sql: Sql;
  log: Logger;
  ring: TokenKeyring;
  metrics?: MetricsRegistry;
}

class HttpError extends QueryError {}

/** Query params typed by the schema. Built from entries: every key is an own data property (no `__proto__` setter). */
function coerceQuery(schema: TSchema, params: URLSearchParams): Record<string, unknown> {
  const props = ((schema as { properties?: Record<string, { type?: string }> }).properties ?? {}) as Record<string, { type?: string }>;
  const entries: [string, unknown][] = [];
  for (const [k, raw] of params) {
    const t = Object.hasOwn(props, k) ? props[k].type : undefined;
    entries.push([k, (t === 'integer' || t === 'number') && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw]);
  }
  return Object.fromEntries(entries);
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? -1);
    if (declared > limit) return reject(new HttpError(413, 'too_large', `body over ${limit} bytes`));
    const parts: Buffer[] = [];
    let len = 0;
    req.on('data', (c: Buffer) => {
      len += c.length;
      if (len > limit) {
        req.destroy();
        reject(new HttpError(413, 'too_large', `body over ${limit} bytes`));
      } else parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts, len)));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, seq?: number, extra: Record<string, string> = {}): void {
  const data = JSON.stringify(body);
  const headers: Record<string, string | number> = { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data), 'cache-control': 'no-store', ...extra };
  if (seq !== undefined) headers[SNAPSHOT_SEQ_HEADER.toLowerCase()] = seq;
  res.writeHead(status, headers).end(data);
}

export class DocWorker {
  readonly cfg: WorkerConfig;
  readonly store: Store;
  readonly cache: PageCache;
  readonly follower: RealtimeFollower | null;
  /** PNG rasterizer child process (SR-08). */
  readonly raster: Rasterizer;
  private readonly log: Logger;
  private readonly ring: TokenKeyring;
  private readonly server: Server;
  private readonly hist: Partial<Record<QueryRoute, Histogram>> = {};
  private readonly responses: Record<string, { inc(n?: number): void }> = {};
  private readonly timeouts: Partial<Record<QueryRoute, { inc(n?: number): void }>> = {};
  /** Queries cut off by the wall-clock guard (tests read it; the metric is linora_docworker_query_timeouts_total). */
  timeoutCount = 0;
  /** Pages refused as larger than this worker's cap (linora_docworker_page_too_large_total). */
  tooLarge = 0;
  port = 0;

  constructor(cfg: WorkerConfig, deps: WorkerDeps) {
    enableLinearRegexFallback();
    this.cfg = cfg;
    this.log = deps.log;
    this.ring = deps.ring;
    this.store = new Store(deps.sql, createBlobStore(cfg.server.blob), cfg.maxBytes);
    this.raster = new Rasterizer({ rssLimitBytes: cfg.rasterRssLimitBytes, heapMb: 256, idleMs: 60_000 });
    this.cache = new PageCache(this.store, cfg.maxBytes, deps.log, {
      loaded: (p, ms) => {
        this.log.info('page loaded', { pageId: p.pageId, seq: p.seq, nodes: p.doc.nodeCount, bytes: p.bytes, ms: Math.round(ms), cached: this.cache.size, usedBytes: this.cache.usedBytes });
        this.follower?.follow(p);
      },
      evicted: (p) => this.follower?.unfollow(p),
    });
    this.follower = cfg.realtimeUrl
      ? new RealtimeFollower(cfg.realtimeUrl, deps.ring, this.store, deps.log, {
          drop: (p, why) => {
            this.log.info('page dropped by realtime', { pageId: p.pageId, why });
            this.cache.evict(p);
          },
          dropFile: (fileId) => this.cache.evictFile(fileId),
        })
      : null;
    const reg = deps.metrics;
    if (reg) {
      for (const r of Object.values(SUFFIX)) this.hist[r] = reg.histogram('linora_docworker_request_ms', 'Doc-worker request time, ms.', MS_BUCKETS, { route: r });
      for (const c of ['2xx', '4xx', '5xx']) this.responses[c] = reg.counter('linora_docworker_responses_total', 'Responses by class.', { class: c });
      for (const r of Object.values(SUFFIX)) this.timeouts[r] = reg.counter('linora_docworker_query_timeouts_total', 'Queries cut off by the wall-clock guard (503).', { route: r });
      reg.gaugeFn('linora_docworker_cache_bytes', 'Bytes accounted to cached pages (cap LINORA_DOCWORKER_MAX_BYTES).', () => this.cache.accountedBytes);
      reg.gaugeFn('linora_docworker_cache_pages', 'Cached pages.', () => this.cache.size);
      reg.gaugeFn('linora_docworker_cache_loads_total', 'Page materializations.', () => this.cache.loads);
      reg.gaugeFn('linora_docworker_cache_evictions_total', 'Page evictions.', () => this.cache.evictions);
      reg.gaugeFn('linora_docworker_live_pages', 'Cached pages synced with realtime.', () => {
        let n = 0;
        for (const p of this.cache.values()) if (p.live) n++;
        return n;
      });
      reg.gaugeFn('linora_docworker_follow_batches_total', 'Live batches received from realtime.', () => this.follower?.stats.batches ?? 0);
      reg.gaugeFn('linora_docworker_follow_reconnects_total', 'Realtime follower reconnects.', () => this.follower?.stats.reconnects ?? 0);
      reg.gaugeFn('linora_docworker_page_too_large_total', 'Pages refused as larger than LINORA_DOCWORKER_MAX_BYTES (routed to the large pool by the API).', () => this.tooLarge);
      reg.gaugeFn('linora_docworker_raster_kills_total', 'Rasterizer children killed or lost (timeout, memory cap, crash).', () => this.raster.kills);
    }
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.headersTimeout = 10_000;
    this.server.requestTimeout = 30_000;
    this.server.keepAliveTimeout = 5_000;
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.cfg.port, this.cfg.host, () => {
        this.port = (this.server.address() as AddressInfo).port;
        resolve(this.port);
      });
    });
  }

  async close(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
    this.server.closeAllConnections?.();
    this.follower?.close();
    this.raster.stop();
    this.cache.clear();
  }

  /** Brings a page up to date: journal catch-up when not live, then the minSeq wait (read-your-writes). */
  async fresh(page: CachedPage, minSeq: number | undefined): Promise<void> {
    if (!page.live && Date.now() - page.lastCatchup >= CATCHUP_INTERVAL_MS) await page.catchUp(this.store);
    if (minSeq === undefined || page.seq >= minSeq) return;
    const deadline = Date.now() + this.cfg.minSeqWaitMs;
    if (page.live) await page.waitFor(minSeq, Math.min(500, this.cfg.minSeqWaitMs));
    if (page.seq < minSeq) await page.catchUp(this.store);
    if (page.seq < minSeq) await page.waitFor(minSeq, Math.max(0, deadline - Date.now()));
    if (page.seq < minSeq) throw new HttpError(503, 'unavailable', `minSeq ${minSeq} not reached (worker at ${page.seq})`, undefined, 1);
  }

  /**
   * `changes` has no minSeq in the contract, so it reads the durable journal head (one PK index lookup) and
   * catches up to it: every batch acknowledged before the request is included (realtime ACKs after commit).
   */
  async toHead(page: CachedPage): Promise<void> {
    const head = await this.store.head(page.pageId);
    if (page.seq >= head) return;
    if (page.live) await page.waitFor(head, 100);
    if (page.seq < head) await page.catchUp(this.store, head);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const t0 = performance.now();
    let route: QueryRoute | null = null;
    let seq: number | undefined;
    try {
      const url = new URL(req.url ?? '/', 'http://worker');
      const m = ROUTE_RE.exec(url.pathname);
      if (!m) throw new HttpError(404, 'not_found', 'no such route');
      route = SUFFIX[m[3]];
      const def = API[route as ApiRoute] as (typeof API)[QueryRoute];
      if (req.method !== def.method) throw new HttpError(404, 'not_found', `${req.method} not supported here`);
      const fileId = m[1].toLowerCase();
      const pageId = m[2].toLowerCase();
      this.authorize(req, fileId);
      if (!UUID_RE.test(fileId) || !UUID_RE.test(pageId)) throw new HttpError(404, 'not_found', 'malformed id');
      let input: Record<string, unknown>;
      if (def.method === 'POST') {
        const raw = await readBody(req, BODY_LIMIT[route] ?? 16 * 1024);
        try {
          input = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>;
        } catch {
          throw new HttpError(400, 'bad_request', 'body is not JSON');
        }
        const err = validate((def as { body: TSchema }).body, input);
        if (err) throw new HttpError(400, 'bad_request', err, { [err.split(':')[0]]: err });
      } else {
        const schema = (def as { query: TSchema }).query;
        input = coerceQuery(schema, url.searchParams);
        const err = validate(schema, input);
        if (err) throw new HttpError(400, 'bad_request', err, { [err.split(':')[0]]: err });
      }
      let page: CachedPage;
      try {
        page = await this.cache.get(pageId, fileId);
      } catch (err) {
        if (err instanceof PageNotFound) throw new HttpError(404, 'not_found', 'page not found');
        if (err instanceof PageTooLarge) {
          // the API routes such pages to the large-memory pool (LINORA_DOCWORKER_LARGE_URLS) when it has one (ADR 0706)
          this.tooLarge++;
          res.setHeader(PAGE_TOO_LARGE_HEADER, '1');
          throw new HttpError(503, 'unavailable', 'page is too large for this doc worker', undefined, 30);
        }
        throw err;
      }
      await this.fresh(page, input.minSeq as number | undefined);
      if (route === 'changes') await this.toHead(page);
      seq = page.seq;
      // Wall-clock guard (SR-01, ADR 0704): synchronous work is preempted after queryTimeoutMs; async work checks a deadline.
      const limit = this.cfg.queryTimeoutMs;
      const run = <T>(fn: () => T): T => {
        try {
          return guarded(fn, limit);
        } catch (err) {
          if (err instanceof QueryTimeout) this.onTimeout(route!);
          throw err;
        }
      };
      switch (route) {
        case 'summary':
          return sendJson(res, 200, run(() => summary(page, input)), seq);
        case 'outline':
          return sendJson(res, 200, run(() => outline(page, input)), seq);
        case 'getNodes':
          return sendJson(res, 200, run(() => getNodes(page, input as never)), seq);
        case 'searchNodes':
          return sendJson(res, 200, run(() => searchNodes(page, input as never, { timeMs: this.cfg.findBudgetMs })), seq);
        case 'changes': {
          const out = await changes(page, input as never, this.store, limit > 0 ? performance.now() + limit : Infinity).catch((err: unknown) => {
            if (err instanceof QueryError && err.status === 503) this.onTimeout(route!);
            throw err;
          });
          return sendJson(res, 200, out, seq);
        }
        case 'render': {
          const out = await render(page, input, { timeoutMs: this.cfg.renderTimeoutMs, guardMs: limit, svgTimeMs: Math.min(1000, limit || 1000), raster: this.raster }).catch((err: unknown) => {
            if (err instanceof QueryTimeout) this.onTimeout(route!);
            throw err;
          });
          res.writeHead(200, { 'content-type': out.contentType, 'content-length': out.body.length, 'cache-control': 'no-store', [SNAPSHOT_SEQ_HEADER.toLowerCase()]: seq }).end(out.body);
          return;
        }
      }
    } catch (err) {
      if (err instanceof QueryTimeout) {
        sendJson(res, 503, { error: 'unavailable', message: `${err.message}; narrow the query (smaller limit, region or subtree)` }, seq, { 'retry-after': '5' });
      } else if (err instanceof QueryError) {
        const extra: Record<string, string> = err.retryAfterS !== undefined ? { 'retry-after': String(err.retryAfterS) } : {};
        sendJson(res, err.status, { error: err.code, message: err.message, ...(err.fields ? { fields: err.fields } : {}) }, seq, extra);
      } else {
        this.log.error('query failed', { route, url: req.url, err });
        if (!res.headersSent) sendJson(res, 500, { error: 'internal', message: 'internal error' }, seq);
        else res.destroy();
      }
    } finally {
      if (route) this.hist[route]?.observe(performance.now() - t0);
      const cls = res.statusCode >= 500 ? '5xx' : res.statusCode >= 400 ? '4xx' : '2xx';
      this.responses[cls]?.inc();
    }
  }

  /**
   * A query ran past the guard: count it. The page stays cached: query code never writes to the Doc (no lazy
   * caches; confirmed with packages/doc), so an interrupted call leaves it consistent, and evicting would let a
   * caller force expensive reloads.
   */
  private onTimeout(route: QueryRoute): void {
    this.timeoutCount++;
    this.timeouts[route]?.inc();
    this.log.warn('query cut off by the wall-clock guard', { route, limitMs: this.cfg.queryTimeoutMs });
  }

  /** Only the API may call (svc token with svc 'api'), and only for the file in the token. */
  private authorize(req: IncomingMessage, fileId: string): void {
    const h = req.headers.authorization;
    if (typeof h !== 'string' || !h.startsWith('Bearer ')) throw new HttpError(401, 'unauthorized', 'service token required');
    const v = verifyToken(this.ring, h.slice(7).trim(), 'svc');
    if (!v.ok) throw new HttpError(401, 'unauthorized' as never, `service token rejected (${v.reason})`);
    if (v.claims.svc !== 'api') throw new HttpError(403, 'forbidden', 'service token is not for the API tier');
    if (typeof v.claims.fid !== 'string' || v.claims.fid.toLowerCase() !== fileId) throw new HttpError(403, 'forbidden', 'service token is for another file');
  }
}

export async function startWorker(cfg: WorkerConfig, deps: WorkerDeps): Promise<DocWorker> {
  const w = new DocWorker(cfg, deps);
  await w.listen();
  return w;
}
