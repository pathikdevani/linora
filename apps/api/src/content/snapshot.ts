// GET .../snapshot: streams the latest gzip snapshot of a page (ADR 0010). The bytes are served as stored
// with Content-Encoding: gzip, so browsers inflate natively; ETag = "pageId:seq". The URL names the page, not a
// seq, so its content changes on every compaction: caches must revalidate (no-cache), and an unchanged
// snapshot costs a 304 (ADR 0311).
// Memory per download is bounded: blobs stream through 64 KiB buffers (local file or S3 GET with backpressure); Postgres chunks
// (1 MiB, STORAGE EXTERNAL so substring reads only the TOAST slices it needs) are read in 128 KiB slices,
// and the next slice is fetched only after the socket has drained.

import type { ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { SNAPSHOT_SEQ_HEADER } from '@linorahq/shared';
import { BlobNotFound, blobReady } from '@linorahq/server-common';
import type { Ctx, Handlers } from '../context.ts';
import { fail } from '../http.ts';

export const SNAPSHOT_CONTENT_TYPE = 'application/vnd.linora.snapshot';
export const PG_SLICE_BYTES = 128 * 1024;

/** Resolves on 'drain' or 'close', removing both listeners (no listener build-up across slices). */
function drained(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

async function streamChunks(ctx: Ctx, pageId: string, seq: string): Promise<void> {
  const { sql } = ctx.app;
  const res = ctx.res;
  for (let idx = 0; ; idx++) {
    const [chunk] = await sql<{ n: number }[]>`select octet_length(data) as n from page_snapshot_chunks where page_id = ${pageId} and seq = ${seq} and part = 0 and idx = ${idx}`;
    if (!chunk) break;
    for (let off = 0; off < chunk.n; off += PG_SLICE_BYTES) {
      if (res.destroyed) return;
      const [row] = await sql<{ data: Buffer }[]>`select substring(data from ${off + 1} for ${PG_SLICE_BYTES}) as data
        from page_snapshot_chunks where page_id = ${pageId} and seq = ${seq} and part = 0 and idx = ${idx}`;
      if (!row) return void res.destroy();
      if (!res.write(row.data)) await drained(res);
    }
  }
  res.end();
}

export const snapshotHandlers: Handlers<'snapshot'> = {
  async snapshot(ctx) {
    const { app } = ctx;
    const { fileId, pageId } = ctx.params;
    const [snap] = await app.sql<{ seq: string; blobKey: string | null; storedBytes: string }[]>`
      select s.seq, s.blob_key as "blobKey", s.stored_bytes as "storedBytes"
      from pages p join page_snapshots s on s.page_id = p.id
      where p.id = ${pageId} and p.file_id = ${fileId} and p.deleted_at is null
      order by s.seq desc limit 1`;
    if (!snap) throw fail.notFound();
    const etag = `"${pageId}:${snap.seq}"`;
    const headers: Record<string, string | string[]> = {
      ...ctx.headers,
      etag,
      [SNAPSHOT_SEQ_HEADER.toLowerCase()]: snap.seq,
      // never `immutable`/max-age: a browser would keep loading an old snapshot and replay the journal since it
      'cache-control': 'private, no-cache',
      vary: 'Origin, Cookie, Authorization',
    };
    if (ctx.req.headers['if-none-match'] === etag) {
      ctx.res.writeHead(304, headers);
      ctx.res.end();
      return;
    }
    headers['content-type'] = SNAPSHOT_CONTENT_TYPE;
    headers['content-encoding'] = 'gzip';
    headers['content-length'] = snap.storedBytes;
    if (snap.blobKey) {
      // local directory or S3-compatible bucket (ADR 0308); invalid keys are refused by the store
      const stream = app.blobs.read(snap.blobKey);
      await blobReady(stream).catch((err: unknown) => {
        stream.destroy();
        if (err instanceof BlobNotFound) throw fail.unavailable('snapshot blob missing', 5);
        throw err;
      });
      ctx.res.writeHead(200, headers);
      await pipeline(stream, ctx.res);
      return;
    }
    ctx.res.writeHead(200, headers);
    await streamChunks(ctx, pageId, snap.seq);
  },
};
