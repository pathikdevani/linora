// Blob stores (ADR 0308): local directory semantics, the S3 client against a fault-injecting fake (retries,
// mid-stream resume, multipart, abort) and against a real S3-compatible store (dev: Versity via
// `npm run s3:up`; CI: LINORA_REQUIRE_S3=1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlobNotFound, LocalBlobStore, S3BlobStore, blobReady, createBlobStore, readBlob, sliceParts, type BlobStore } from '../src/blob/index.ts';
import { signV4 } from '../src/blob/sigv4.ts';
import { loadServerConfig } from '../src/config.ts';
import { createTestBucket, s3Unavailable } from '../src/testing.ts';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const collect = async (store: BlobStore, key: string) => readBlob(store, key, 1 << 30);

async function roundTrip(store: BlobStore): Promise<void> {
  const parts = [randomBytes(1000), randomBytes(70_000), Buffer.from('tail')];
  await store.write('pages/p1/7.snap.gz', parts);
  assert.equal(sha(await collect(store, 'pages/p1/7.snap.gz')), sha(Buffer.concat(parts)));
  const s = store.read('pages/p1/7.snap.gz');
  await blobReady(s);
  s.destroy();
  await assert.rejects(blobReady(store.read('pages/p1/missing.snap.gz')), BlobNotFound);
  await store.remove('pages/p1/7.snap.gz');
  await store.remove('pages/p1/7.snap.gz'); // missing is fine
  await assert.rejects(collect(store, 'pages/p1/7.snap.gz'), BlobNotFound);
  for (const bad of ['../etc/passwd', '/abs', 'pages//x', 'pages/../x', 'a b', '']) assert.throws(() => store.read(bad), /invalid blob key/, bad);
}

test('local store: atomic writes, ready/BlobNotFound, key validation', async () => {
  await roundTrip(new LocalBlobStore(mkdtempSync(join(tmpdir(), 'linora-blob-'))));
});

test('config: LINORA_BLOB_STORE picks the store; s3 needs bucket and credentials', () => {
  const base = { NODE_ENV: 'test', DATABASE_URL: 'postgres://x@y/z' };
  assert.equal(loadServerConfig(base, { tokenKeys: false }).blob.kind, 'local');
  assert.throws(() => loadServerConfig({ ...base, LINORA_BLOB_STORE: 's3' }, { tokenKeys: false }), /LINORA_S3_BUCKET is required[\s\S]*LINORA_S3_ACCESS_KEY_ID[\s\S]*LINORA_S3_SECRET_ACCESS_KEY/);
  const c = loadServerConfig({ ...base, LINORA_BLOB_STORE: 's3', LINORA_S3_ENDPOINT: 'http://127.0.0.1:9000', LINORA_S3_BUCKET: 'linora-blobs', LINORA_S3_ACCESS_KEY_ID: 'a', LINORA_S3_SECRET_ACCESS_KEY: 'b' }, { tokenKeys: false }).blob;
  assert.ok(c.kind === 's3' && c.s3.forcePathStyle && c.s3.region === 'us-east-1');
  const aws = loadServerConfig({ ...base, LINORA_BLOB_STORE: 's3', LINORA_S3_REGION: 'eu-west-1', LINORA_S3_BUCKET: 'linora-blobs', LINORA_S3_ACCESS_KEY_ID: 'a', LINORA_S3_SECRET_ACCESS_KEY: 'b' }, { tokenKeys: false }).blob;
  assert.ok(aws.kind === 's3' && aws.s3.endpoint === 'https://s3.eu-west-1.amazonaws.com' && !aws.s3.forcePathStyle);
  assert.equal(createBlobStore({ kind: 'local', dir: tmpdir() }).kind, 'local');
  // parts are sliced as views across inputs, never copied
  const a = new Uint8Array(7);
  const slices = sliceParts([a, new Uint8Array(5)], 12, 5);
  assert.deepEqual(slices.map((s) => s.reduce((n, p) => n + p.length, 0)), [5, 5, 2]);
  assert.equal(slices[0][0].buffer, a.buffer);
});

// ---------------------------------------------------------------- fault-injecting fake S3

interface Fake {
  url: string;
  objects: Map<string, Buffer>;
  /** Fail the next N requests matching a predicate. */
  faults: { match: (m: string, url: string) => boolean; left: number; kind: '500' | 'drop' | 'cut' }[];
  log: string[];
  badSignatures: number;
  close(): Promise<void>;
}

const CREDS = { accessKeyId: 'test', secretAccessKey: 'test-secret' };

async function fakeS3(): Promise<Fake> {
  const objects = new Map<string, Buffer>();
  const uploads = new Map<string, Map<number, Buffer>>();
  const f: Fake = { url: '', objects, faults: [], log: [], badSignatures: 0, close: async () => {} };
  const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const u = new URL(req.url!, 'http://x');
    f.log.push(`${req.method} ${u.pathname}${u.search}`);
    // verify the signature as a server would: recompute from what arrived on the wire
    const auth = String(req.headers.authorization ?? '');
    const signed = /SignedHeaders=([^,]+)/.exec(auth)?.[1].split(';') ?? [];
    // own data properties from entries: a header name from the request never reaches a property setter
    const hdrs: Record<string, string> = Object.fromEntries(signed.filter((h) => h !== 'x-amz-date').map((h) => [h, String(req.headers[h])]));
    const query = [...u.searchParams].map(([k, v]) => [k, v] as [string, string]);
    const expect = signV4({ method: req.method!, path: u.pathname, query, headers: hdrs, payloadHash: String(req.headers['x-amz-content-sha256']), region: 'us-east-1', creds: CREDS, amzDate: String(req.headers['x-amz-date']) });
    if (expect.headers.authorization !== auth || (req.headers['x-amz-content-sha256'] !== 'UNSIGNED-PAYLOAD' && body.length && sha(body) !== req.headers['x-amz-content-sha256'])) {
      f.badSignatures++;
      return void res.writeHead(403).end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
    }
    const fault = f.faults.find((x) => x.left > 0 && x.match(req.method!, req.url!));
    if (fault && fault.kind !== 'cut') {
      fault.left--;
      if (fault.kind === 'drop') return void req.socket.destroy();
      return void res.writeHead(500).end('<Error><Code>InternalError</Code><Message>injected</Message></Error>');
    }
    const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const q = u.searchParams;
    if (req.method === 'PUT' && q.has('partNumber')) {
      uploads.get(q.get('uploadId')!)!.set(Number(q.get('partNumber')), body);
      return void res.writeHead(200, { etag: `"${sha(body).slice(0, 16)}"` }).end();
    }
    if (req.method === 'POST' && q.has('uploads')) {
      const id = randomBytes(6).toString('hex');
      uploads.set(id, new Map());
      return void res.writeHead(200).end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (req.method === 'POST' && q.has('uploadId')) {
      const parts = uploads.get(q.get('uploadId')!)!;
      objects.set(key, Buffer.concat([...parts.keys()].sort((a, b) => a - b).map((n) => parts.get(n)!)));
      uploads.delete(q.get('uploadId')!);
      return void res.writeHead(200).end('<CompleteMultipartUploadResult><ETag>"x"</ETag></CompleteMultipartUploadResult>');
    }
    if (req.method === 'DELETE' && q.has('uploadId')) {
      uploads.delete(q.get('uploadId')!);
      return void res.writeHead(204).end();
    }
    if (req.method === 'PUT') {
      objects.set(key, body);
      return void res.writeHead(200, { etag: `"${sha(body).slice(0, 16)}"` }).end();
    }
    if (req.method === 'DELETE') {
      objects.delete(key);
      return void res.writeHead(204).end();
    }
    if (req.method === 'GET') {
      const obj = objects.get(key);
      if (!obj) return void res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
      const etag = `"${sha(obj).slice(0, 16)}"`;
      if (req.headers['if-match'] && req.headers['if-match'] !== etag) return void res.writeHead(412).end('<Error><Code>PreconditionFailed</Code></Error>');
      const from = Number(/bytes=(\d+)-/.exec(String(req.headers.range ?? ''))?.[1] ?? 0);
      const slice = obj.subarray(from);
      res.writeHead(from ? 206 : 200, { etag, 'content-length': slice.length });
      if (fault?.kind === 'cut') {
        // send part of the body, then kill the connection
        fault.left--;
        res.write(slice.subarray(0, Math.floor(slice.length / 3)), () => setTimeout(() => req.socket.destroy(), 5));
        return;
      }
      return void res.end(slice);
    }
    res.writeHead(400).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  f.url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  f.close = () => new Promise<void>((r) => srv.close(() => r()));
  return f;
}

test('S3 client vs a faulty server: signed requests, retries, mid-stream resume, multipart with a failed part', async () => {
  const f = await fakeS3();
  const store = new S3BlobStore({ endpoint: f.url, region: 'us-east-1', bucket: 'linora-fake', credentials: CREDS, forcePathStyle: true, prefix: 'linora', partSize: 5 * 1024 * 1024, multipartThreshold: 6 * 1024 * 1024, maxAttempts: 4 });
  try {
    await roundTrip(store);
    assert.equal(f.badSignatures, 0, 'every request carried a valid SigV4 signature');
    assert.ok([...f.log].some((l) => l.startsWith('PUT /linora-fake/linora/pages/p1/7.snap.gz')), 'path-style URL with the prefix');
    // transient 500s and dropped connections are retried
    f.faults.push({ match: (m) => m === 'PUT', left: 2, kind: '500' }, { match: (m) => m === 'GET', left: 1, kind: 'drop' });
    const small = randomBytes(5000);
    await store.write('pages/p2/1.snap.gz', [small]);
    assert.equal(sha(await collect(store, 'pages/p2/1.snap.gz')), sha(small));
    assert.ok(store.retries >= 3, `retries ${store.retries}`);
    // a connection cut mid-body resumes with Range + If-Match: the bytes are complete and in order
    const big = randomBytes(3 * 1024 * 1024);
    await store.write('pages/p3/1.snap.gz', [big]);
    f.faults.push({ match: (m, url) => m === 'GET' && url.includes('p3'), left: 2, kind: 'cut' });
    assert.equal(sha(await collect(store, 'pages/p3/1.snap.gz')), sha(big));
    assert.equal(store.resumes, 2);
    assert.ok(f.log.filter((l) => l.startsWith('GET') && l.includes('p3')).length >= 3);
    // multipart: 13 MiB from two input parts = 3 parts (5 + 5 + 3), one part upload fails once
    const m1 = randomBytes(9 * 1024 * 1024);
    const m2 = randomBytes(4 * 1024 * 1024);
    f.faults.push({ match: (m, url) => m === 'PUT' && url.includes('partNumber=2'), left: 1, kind: '500' });
    await store.write('pages/p4/1.snap.gz', [m1, m2]);
    assert.equal(f.log.filter((l) => l.includes('partNumber=')).length, 4, '3 parts + 1 retry');
    assert.equal(sha(f.objects.get('linora/pages/p4/1.snap.gz')!), sha(Buffer.concat([m1, m2])));
    // a part that keeps failing aborts the upload and surfaces the error
    f.faults.push({ match: (m, url) => m === 'PUT' && url.includes('partNumber=1'), left: 10, kind: '500' });
    await assert.rejects(store.write('pages/p5/1.snap.gz', [m1, m2]), /InternalError/);
    assert.ok(f.log.some((l) => l.startsWith('DELETE') && l.includes('uploadId=')), 'aborted');
    assert.equal(f.objects.has('linora/pages/p5/1.snap.gz'), false);
    assert.equal(f.badSignatures, 0);
  } finally {
    store.close();
    await f.close();
  }
});

// ---------------------------------------------------------------- real S3-compatible store

const s3skip = await s3Unavailable();

test('S3 client vs a real S3-compatible store: round trip, multipart, streaming read, missing keys', { skip: s3skip ?? false }, async () => {
  const b = await createTestBucket({ partSize: 5 * 1024 * 1024, multipartThreshold: 6 * 1024 * 1024 });
  try {
    await roundTrip(b.store);
    const big = [randomBytes(8 * 1024 * 1024), randomBytes(7 * 1024 * 1024)];
    const t0 = performance.now();
    await b.store.write('pages/big/1.snap.gz', big);
    const wMs = performance.now() - t0;
    const t1 = performance.now();
    const got = await collect(b.store, 'pages/big/1.snap.gz');
    console.log(`S3 15 MiB: multipart write ${wMs.toFixed(0)} ms, read ${(performance.now() - t1).toFixed(0)} ms`);
    assert.equal(sha(got), sha(Buffer.concat(big)));
    assert.deepEqual((await b.store.list()).sort(), ['pages/big/1.snap.gz']);
  } finally {
    await b.drop();
  }
});
