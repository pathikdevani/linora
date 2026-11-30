// Query proxy to the doc-worker tier (ADR 0021; docs/architecture/doc-workers.md). The API has already
// authenticated the caller and checked scope + role + tenant; it then forwards the public request
// (same path, query string and JSON body) to the worker that owns the page, chosen by rendezvous hashing
// of pageId so each page stays warm in one worker. Authentication to the worker is a short-lived HMAC
// service token {typ:'svc', svc:'api', fid} signed with LINORA_TOKEN_KEYS (the worker accepts only svc
// 'api' and checks fid against the path). The response (status, JSON or binary body, Retry-After,
// X-Linora-Seq) is streamed back without buffering.

import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PAGE_TOO_LARGE_HEADER, signToken, type TokenKeyring } from '@linorahq/server-common';
import { TtlCache } from '../ratelimit.ts';
import { fail } from '../http.ts';

/** Service tokens for workers live a minute: the API mints one per request after authorizing it. */
const SVC_TTL_S = 60;
const PASS_HEADERS = ['content-type', 'retry-after', 'x-linora-seq', 'etag', 'cache-control'] as const;

export interface DocWorkerRequest {
  method: 'GET' | 'POST';
  /** Public path + query string, e.g. "/v1/files/F/pages/P/outline?depth=2". */
  pathAndQuery: string;
  fileId: string;
  pageId: string;
  body: Buffer | null;
  /** Estimated load size of the page (estimatePageBytes), when the large pool is configured. */
  estimateBytes?: number;
}

export interface DocWorkerClient {
  /** Forwards and streams the worker's answer into `res`. Throws HttpError(503) when no worker answers. */
  forward(req: DocWorkerRequest, res: ServerResponse, extraHeaders: Record<string, string>): Promise<void>;
  /** True when routing needs `estimateBytes` (a large pool exists). */
  readonly wantsEstimate?: boolean;
}

export interface DocWorkerPools {
  /** Regular workers (LINORA_DOCWORKER_URLS). */
  urls: readonly string[];
  /** Large-memory workers (LINORA_DOCWORKER_LARGE_URLS); empty = none. */
  largeUrls?: readonly string[];
  /** Pages estimated at or above this go to the large pool. */
  largePageBytes?: number;
}

/** Rendezvous (highest random weight) hashing: stable owner per page, minimal movement when the set changes. */
export function pickWorker(urls: readonly string[], pageId: string): string {
  let best = urls[0];
  let bestScore = -1;
  for (const u of urls) {
    const score = createHash('sha256').update(u).update('\0').update(pageId).digest().readUInt32BE(0);
    if (score > bestScore) {
      bestScore = score;
      best = u;
    }
  }
  return best;
}

/**
 * Two pools (ADR 0706): pages whose estimated load size is at least `largePageBytes` go to the large-memory pool.
 * A regular worker that still refuses a page as too large (the estimate missed growth since the last snapshot)
 * answers 503 with `x-linora-page-too-large`; the request is then retried once on the large pool, and the page is
 * remembered (bounded, 10 min) so its next requests go there directly. Without a large pool the 503 passes through.
 */
export class HttpDocWorkers implements DocWorkerClient {
  private readonly urls: readonly string[];
  private readonly largeUrls: readonly string[];
  private readonly largePageBytes: number;
  private readonly ring: TokenKeyring;
  private readonly timeoutMs: number;
  /** Pages a regular worker refused as too large, by pageId. */
  private readonly knownLarge = new TtlCache<true>(10 * 60_000, 10_000);
  readonly wantsEstimate: boolean;
  /** Requests sent to the large pool (metric + tests). */
  largeRouted = 0;
  /** Of those, retries after a regular worker refused the page. */
  largeRetried = 0;

  constructor(pools: readonly string[] | DocWorkerPools, ring: TokenKeyring, timeoutMs = 10_000) {
    const p: DocWorkerPools = Array.isArray(pools) ? { urls: pools as readonly string[] } : (pools as DocWorkerPools);
    if (!p.urls.length) throw new Error('HttpDocWorkers needs at least one URL');
    this.urls = p.urls;
    this.largeUrls = p.largeUrls ?? [];
    this.largePageBytes = p.largePageBytes ?? 1024 * 1024 * 1024;
    this.wantsEstimate = this.largeUrls.length > 0;
    this.ring = ring;
    this.timeoutMs = timeoutMs;
  }

  serviceToken(fileId: string, nowS: number): string {
    return signToken(this.ring, { typ: 'svc', v: 1, svc: 'api', fid: fileId, iat: nowS, exp: nowS + SVC_TTL_S });
  }

  /** The pool a page goes to first. */
  poolFor(req: DocWorkerRequest): 'regular' | 'large' {
    if (!this.largeUrls.length) return 'regular';
    if (this.knownLarge.get(req.pageId, Date.now())) return 'large';
    return (req.estimateBytes ?? 0) >= this.largePageBytes ? 'large' : 'regular';
  }

  private async send(base: string, req: DocWorkerRequest): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.serviceToken(req.fileId, Math.floor(Date.now() / 1000))}` };
    if (req.body) headers['content-type'] = 'application/json';
    try {
      return await fetch(base + req.pathAndQuery, { method: req.method, headers, body: req.body ?? undefined, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      throw fail.unavailable(`doc worker unreachable (${(err as Error).name})`, 2);
    }
  }

  async forward(req: DocWorkerRequest, res: ServerResponse, extraHeaders: Record<string, string>): Promise<void> {
    const pool = this.poolFor(req);
    if (pool === 'large') this.largeRouted++;
    let upstream = await this.send(pickWorker(pool === 'large' ? this.largeUrls : this.urls, req.pageId), req);
    if (pool === 'regular' && upstream.status === 503 && upstream.headers.get(PAGE_TOO_LARGE_HEADER) && this.largeUrls.length) {
      await upstream.body?.cancel();
      this.knownLarge.set(req.pageId, true, Date.now());
      this.largeRouted++;
      this.largeRetried++;
      upstream = await this.send(pickWorker(this.largeUrls, req.pageId), req);
    }
    const out: Record<string, string> = { ...extraHeaders };
    for (const h of PASS_HEADERS) {
      const v = upstream.headers.get(h);
      if (v !== null) out[h] = v;
    }
    res.writeHead(upstream.status, out);
    if (!upstream.body) {
      res.end();
      return;
    }
    await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream<Uint8Array>), res);
  }
}
