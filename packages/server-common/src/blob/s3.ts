// S3-compatible blob store (ADR 0308): AWS S3, MinIO, Versity, R2, GCS (XML API), Ceph... No SDK: SigV4 with
// node:crypto (sigv4.ts) over node:http(s) with a keep-alive agent.
// - write: one PUT up to `multipartThreshold` (body streamed from the given parts, never concatenated, SHA-256
//   signed so the store verifies it), else multipart: parts of `partSize` cut as views across the input
//   parts, uploaded `partConcurrency` at a time, each signed and retried; the upload is aborted on failure.
// - read: a lazy GET stream with backpressure. Errors before the first byte are retried; a connection lost
//   mid-stream resumes with `Range: bytes=<n>-` + `If-Match: <etag>` (the object cannot change underneath).
// - remove: DELETE (missing keys are fine). Retries: network errors, 5xx, 429 and SlowDown, with full-jitter
//   exponential backoff, up to `maxAttempts`.

import { createHash } from 'node:crypto';
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { BlobNotFound, checkBlobKey, type BlobStore } from './store.ts';
import { EMPTY_SHA256, encodePath, signV4, type SigV4Credentials } from './sigv4.ts';
import { trimSlashes, trimTrailingSlashes } from '../url.ts';

export interface S3Config {
  /** Base URL, e.g. http://127.0.0.1:9000 (MinIO/Versity) or https://s3.eu-west-1.amazonaws.com. */
  endpoint: string;
  region: string;
  bucket: string;
  credentials: SigV4Credentials;
  /** Path-style URLs (endpoint/bucket/key); false = virtual-hosted (bucket.endpoint/key). */
  forcePathStyle: boolean;
  /** Optional key prefix inside the bucket ("linora/"). */
  prefix?: string;
  /** Single PUT up to this size, multipart above (default 16 MiB). */
  multipartThreshold?: number;
  /** Multipart part size (default 8 MiB; S3 minimum 5 MiB except the last part). */
  partSize?: number;
  partConcurrency?: number;
  /** Attempts per request (default 4). */
  maxAttempts?: number;
  /** Socket inactivity timeout per request (default 30 s). */
  timeoutMs?: number;
  /** Connections per store (default 32). */
  maxSockets?: number;
}

export class S3Error extends Error {
  readonly status: number;
  readonly s3Code: string;
  constructor(status: number, s3Code: string, message: string) {
    super(`S3 ${status} ${s3Code}: ${message}`);
    this.name = 'S3Error';
    this.status = status;
    this.s3Code = s3Code;
  }
}

const MiB = 1024 * 1024;
const RETRY_CODES = new Set(['SlowDown', 'InternalError', 'ServiceUnavailable', 'RequestTimeout', 'RequestTimeTooSkewed']);

interface Req {
  method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'HEAD';
  key: string | null;
  query?: [string, string][];
  headers?: Record<string, string>;
  body?: readonly Uint8Array[];
  /** Hex SHA-256 of the body (computed when absent and a body is given). */
  payloadHash?: string;
}

function sha256Parts(parts: readonly Uint8Array[]): string {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest('hex');
}

function xmlTag(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return m ? m[1] : null;
}

function readAll(res: IncomingMessage, limit = 1 * MiB): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let n = 0;
    res.on('data', (c: Buffer) => {
      n += c.length;
      if (n <= limit) parts.push(c);
    });
    res.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    res.on('error', reject);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class S3BlobStore implements BlobStore {
  readonly kind = 's3' as const;
  readonly cfg: Required<Omit<S3Config, 'prefix'>> & { prefix: string };
  private readonly base: URL;
  private readonly agent: HttpAgent | HttpsAgent;
  private readonly https: boolean;
  /** Requests retried (metric + tests). */
  retries = 0;
  /** GETs resumed with a Range after a mid-stream failure. */
  resumes = 0;

  constructor(c: S3Config) {
    this.cfg = {
      multipartThreshold: 16 * MiB,
      partSize: 8 * MiB,
      partConcurrency: 4,
      maxAttempts: 4,
      timeoutMs: 30_000,
      maxSockets: 32,
      ...c,
      prefix: c.prefix ? trimSlashes(c.prefix) + '/' : '',
    };
    if (this.cfg.partSize < 5 * MiB) throw new Error('S3 partSize must be >= 5 MiB');
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(c.bucket)) throw new Error(`invalid S3 bucket name "${c.bucket}"`);
    this.base = new URL(c.endpoint);
    this.https = this.base.protocol === 'https:';
    const opts = { keepAlive: true, maxSockets: this.cfg.maxSockets, keepAliveMsecs: 10_000 };
    this.agent = this.https ? new HttpsAgent(opts) : new HttpAgent(opts);
  }

  close(): void {
    this.agent.destroy();
  }

  private target(key: string | null): { host: string; path: string } {
    const objectPath = key === null ? '' : '/' + this.cfg.prefix + checkBlobKey(key);
    const port = this.base.port ? `:${this.base.port}` : '';
    if (this.cfg.forcePathStyle) return { host: this.base.hostname + port, path: encodePath(`${trimTrailingSlashes(this.base.pathname)}/${this.cfg.bucket}${objectPath}`) };
    return { host: `${this.cfg.bucket}.${this.base.hostname}${port}`, path: encodePath(objectPath || '/') };
  }

  /** One signed request (no retry). Resolves with the response; the caller consumes or destroys it. */
  private once(r: Req): Promise<IncomingMessage> {
    const { host, path } = this.target(r.key);
    const body = r.body ?? [];
    const len = body.reduce((n, p) => n + p.length, 0);
    const payloadHash = r.payloadHash ?? (body.length ? sha256Parts(body) : EMPTY_SHA256);
    const headers: Record<string, string> = { host, ...(r.headers ?? {}) };
    if (r.method === 'PUT' || r.method === 'POST') headers['content-length'] = String(len);
    const signed = signV4({ method: r.method, path, query: r.query, headers, payloadHash, region: this.cfg.region, creds: this.cfg.credentials });
    const qs = (r.query ?? []).map(([k, v]) => (v === '' ? encodeURIComponent(k) : `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)).join('&');
    const request = this.https ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = request(
        { protocol: this.base.protocol, hostname: this.cfg.forcePathStyle ? this.base.hostname : `${this.cfg.bucket}.${this.base.hostname}`, port: this.base.port || undefined, method: r.method, path: qs ? `${path}?${qs}` : path, headers: signed.headers, agent: this.agent, timeout: this.cfg.timeoutMs },
        resolve,
      );
      req.on('timeout', () => req.destroy(new Error('S3 request timed out')));
      req.on('error', reject);
      // stream the parts in order with backpressure: no concatenated copy of the payload
      let i = 0;
      const pump = () => {
        while (i < body.length) {
          if (!req.write(body[i++])) return void req.once('drain', pump);
        }
        req.end();
      };
      pump();
    });
  }

  private retryable(status: number, code: string): boolean {
    return status >= 500 || status === 429 || RETRY_CODES.has(code);
  }

  private async backoff(attempt: number): Promise<void> {
    this.retries++;
    await sleep(Math.random() * Math.min(2000, 100 * 2 ** attempt));
  }

  /** Request with retries; returns a 2xx response, or the final error. `ok` statuses besides 2xx (e.g. 404 for DELETE). */
  private async send(r: Req, ok: readonly number[] = []): Promise<IncomingMessage> {
    let last: Error | null = null;
    for (let attempt = 0; attempt < this.cfg.maxAttempts; attempt++) {
      if (attempt > 0) await this.backoff(attempt);
      let res: IncomingMessage;
      try {
        res = await this.once(r);
      } catch (err) {
        last = err as Error;
        continue;
      }
      const status = res.statusCode ?? 0;
      if ((status >= 200 && status < 300) || ok.includes(status)) return res;
      const xml = await readAll(res).catch(() => '');
      const code = xmlTag(xml, 'Code') ?? `HTTP${status}`;
      const err = new S3Error(status, code, xmlTag(xml, 'Message') ?? (r.key ?? this.cfg.bucket));
      if (status === 404 && r.key !== null && (code === 'NoSuchKey' || code === 'HTTP404')) throw new BlobNotFound(r.key);
      if (!this.retryable(status, code)) throw err;
      last = err;
    }
    throw last ?? new Error('S3 request failed');
  }

  // ------------------------------------------------------------ the three calls

  read(key: string): Readable {
    checkBlobKey(key);
    return new S3ReadStream(this, key);
  }

  /** @internal GET (optionally a byte range of a known version). */
  async get(key: string, from: number, etag: string | null): Promise<IncomingMessage> {
    const headers: Record<string, string> = {};
    if (from > 0) headers.range = `bytes=${from}-`;
    if (etag) headers['if-match'] = etag;
    return this.send({ method: 'GET', key, headers });
  }

  async write(key: string, parts: readonly Uint8Array[]): Promise<void> {
    checkBlobKey(key);
    const total = parts.reduce((n, p) => n + p.length, 0);
    if (total <= this.cfg.multipartThreshold) {
      const res = await this.send({ method: 'PUT', key, body: parts, headers: { 'content-type': 'application/octet-stream' } });
      res.resume();
      return;
    }
    await this.multipart(key, parts, total);
  }

  async remove(key: string): Promise<void> {
    checkBlobKey(key);
    try {
      const res = await this.send({ method: 'DELETE', key }, [404]);
      res.resume();
    } catch (err) {
      if (!(err instanceof BlobNotFound)) throw err;
    }
  }

  // ------------------------------------------------------------ multipart

  private async multipart(key: string, parts: readonly Uint8Array[], total: number): Promise<void> {
    const created = await this.send({ method: 'POST', key, query: [['uploads', '']], headers: { 'content-type': 'application/octet-stream' } });
    const uploadId = xmlTag(await readAll(created), 'UploadId');
    if (!uploadId) throw new S3Error(created.statusCode ?? 0, 'NoUploadId', 'CreateMultipartUpload returned no UploadId');
    try {
      const slices = sliceParts(parts, total, this.cfg.partSize);
      const etags: string[] = new Array(slices.length);
      let next = 0;
      const worker = async () => {
        while (next < slices.length) {
          const n = next++;
          const res = await this.send({ method: 'PUT', key, query: [['partNumber', String(n + 1)], ['uploadId', uploadId]], body: slices[n] });
          res.resume();
          const etag = res.headers.etag;
          if (!etag) throw new S3Error(res.statusCode ?? 0, 'NoETag', `part ${n + 1} returned no ETag`);
          etags[n] = etag;
        }
      };
      await Promise.all(Array.from({ length: Math.min(this.cfg.partConcurrency, slices.length) }, worker));
      const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
      const done = await this.send({ method: 'POST', key, query: [['uploadId', uploadId]], body: [Buffer.from(xml)], headers: { 'content-type': 'application/xml' } });
      // S3 can answer 200 with an error document for CompleteMultipartUpload
      const body = await readAll(done);
      if (xmlTag(body, 'Code')) throw new S3Error(200, xmlTag(body, 'Code')!, xmlTag(body, 'Message') ?? 'complete failed');
    } catch (err) {
      await this.send({ method: 'DELETE', key, query: [['uploadId', uploadId]] }, [404]).then((r) => r.resume(), () => {});
      throw err;
    }
  }

  // ------------------------------------------------------------ admin (dev and tests)

  /** Creates the bucket if missing. */
  async ensureBucket(): Promise<void> {
    const body = this.cfg.region === 'us-east-1' ? [] : [Buffer.from(`<CreateBucketConfiguration><LocationConstraint>${this.cfg.region}</LocationConstraint></CreateBucketConfiguration>`)];
    try {
      const res = await this.send({ method: 'PUT', key: null, body }, [409]);
      res.resume();
    } catch (err) {
      if (!(err instanceof S3Error && (err.s3Code === 'BucketAlreadyOwnedByYou' || err.s3Code === 'BucketAlreadyExists'))) throw err;
    }
  }

  /** Lists keys under a prefix (one page of up to 1000; tests and cleanup). */
  async list(prefix = ''): Promise<string[]> {
    const res = await this.send({ method: 'GET', key: null, query: [['list-type', '2'], ['prefix', this.cfg.prefix + prefix]] });
    const xml = await readAll(res, 16 * MiB);
    return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1].slice(this.cfg.prefix.length));
  }

  /** Deletes the bucket (it must be empty). */
  async deleteBucket(): Promise<void> {
    const res = await this.send({ method: 'DELETE', key: null }, [404]);
    res.resume();
  }
}

/** Cuts `parts` into chunks of `size` bytes as subarray views (no copies); the last chunk may be smaller. */
export function sliceParts(parts: readonly Uint8Array[], total: number, size: number): Uint8Array[][] {
  const out: Uint8Array[][] = [];
  let cur: Uint8Array[] = [];
  let curLen = 0;
  for (const p of parts) {
    let off = 0;
    while (off < p.length) {
      const take = Math.min(size - curLen, p.length - off);
      cur.push(p.subarray(off, off + take));
      curLen += take;
      off += take;
      if (curLen === size) {
        out.push(cur);
        cur = [];
        curLen = 0;
      }
    }
  }
  if (curLen > 0 || out.length === 0) out.push(cur);
  void total;
  return out;
}

/** GET with backpressure; retried before the first byte and resumed by Range after it. */
class S3ReadStream extends Readable {
  private readonly store: S3BlobStore;
  private readonly key: string;
  private res: IncomingMessage | null = null;
  private started = false;
  private delivered = 0;
  private etag: string | null = null;
  private resumesLeft: number;

  constructor(store: S3BlobStore, key: string) {
    super({ highWaterMark: 64 * 1024 });
    this.store = store;
    this.key = key;
    this.resumesLeft = store.cfg.maxAttempts;
    // open eagerly so 'ready' / BlobNotFound arrive before the caller writes response headers
    queueMicrotask(() => void this.open(true));
  }

  private async open(first: boolean): Promise<void> {
    if (this.destroyed) return;
    let res: IncomingMessage;
    try {
      res = await this.store.get(this.key, this.delivered, this.etag);
    } catch (err) {
      this.destroy(err as Error);
      return;
    }
    if (this.destroyed) return void res.destroy();
    this.res = res;
    if (first) {
      this.etag = (res.headers.etag as string | undefined) ?? null;
      this.emit('ready');
    }
    res.on('data', (c: Buffer) => {
      this.delivered += c.length;
      if (!this.push(c)) res.pause();
    });
    res.on('end', () => {
      if (res.complete) this.push(null);
      else this.lost(new Error('S3 response ended early'));
    });
    res.on('error', (err) => this.lost(err));
    res.on('aborted', () => this.lost(new Error('S3 response aborted')));
    if (this.started) res.resume();
  }

  /** A connection lost mid-stream: resume from `delivered` (same ETag) or give up. */
  private lost(err: Error): void {
    if (this.destroyed || !this.res) return;
    const dead = this.res;
    this.res = null;
    dead.removeAllListeners('data');
    dead.removeAllListeners('end');
    dead.destroy();
    if (this.resumesLeft-- <= 0) return void this.destroy(err);
    this.store.resumes++;
    void this.open(false);
  }

  override _read(): void {
    this.started = true;
    this.res?.resume();
  }

  override _destroy(err: Error | null, cb: (e: Error | null) => void): void {
    this.res?.destroy();
    cb(err);
  }
}
