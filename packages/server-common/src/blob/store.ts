// Blob store behind three calls (ADR 0308): read (stream), write (atomic, from parts already in memory), remove.
// Implementations: LocalBlobStore (a directory: dev, single host) and S3BlobStore (any S3-compatible bucket).
// Keys come from the database ("pages/<pageId>/<seq>.snap.gz"); both stores refuse keys outside a strict
// pattern, so a corrupted or hostile row cannot address files outside the store.
//
// read() returns a Readable that emits 'ready' once the source is open (fs emits it natively) and fails with
// BlobNotFound (code ENOENT) for a missing key, so callers can decide on a status before writing a response.

import { createReadStream } from 'node:fs';
import { mkdir, open, rename, rm, unlink } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';

export interface BlobStore {
  readonly kind: 'local' | 's3';
  /** Streams a blob; errors with BlobNotFound when missing. Emits 'ready' when the source is open. */
  read(key: string): Readable;
  /** Writes parts (in order) atomically under `key`: readers see the whole blob or none. */
  write(key: string, parts: readonly Uint8Array[]): Promise<void>;
  /** Removes a blob; missing keys are ignored. */
  remove(key: string): Promise<void>;
}

export class BlobNotFound extends Error {
  readonly code = 'ENOENT';
  constructor(key: string) {
    super(`blob not found: ${key}`);
    this.name = 'BlobNotFound';
  }
}

const KEY_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/** Throws for keys that could escape the store (absolute, `..`, odd characters) or are too long. */
export function checkBlobKey(key: string): string {
  if (typeof key !== 'string' || key.length > 1024 || !KEY_RE.test(key) || key.split('/').some((s) => s === '.' || s === '..')) {
    throw new Error(`invalid blob key: ${JSON.stringify(String(key).slice(0, 80))}`);
  }
  return key;
}

/** Resolves when `stream` is open ('ready'), rejects on its first error (e.g. BlobNotFound). */
export function blobReady(stream: Readable): Promise<void> {
  return new Promise((resolve, reject) => {
    const ok = () => {
      stream.off('error', bad);
      resolve();
    };
    const bad = (err: Error) => {
      stream.off('ready', ok);
      reject(err);
    };
    stream.once('ready', ok);
    stream.once('error', bad);
  });
}

/** Reads a whole blob, refusing more than `maxBytes` (callers bound memory). */
export async function readBlob(store: BlobStore, key: string, maxBytes: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of store.read(key) as AsyncIterable<Buffer>) {
    n += c.length;
    if (n > maxBytes) throw new Error(`blob ${key} exceeds ${maxBytes} bytes`);
    parts.push(c);
  }
  return Buffer.concat(parts, n);
}

/** A directory. Writes are temp file + fsync + rename, so a crashed writer leaves only a temp file. */
export class LocalBlobStore implements BlobStore {
  readonly kind = 'local' as const;
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  /** Absolute path of a key; throws when the key is invalid or escapes the root. */
  path(key: string): string {
    const p = resolve(this.root, checkBlobKey(key));
    if (!p.startsWith(this.root + sep)) throw new Error(`blob key escapes the blob directory: ${key}`);
    return p;
  }

  /** Streams a blob in 64 KiB reads. */
  read(key: string): Readable {
    const s = createReadStream(this.path(key), { highWaterMark: 64 * 1024 });
    // map ENOENT to BlobNotFound (same error for every store)
    const emit = s.emit.bind(s);
    s.emit = ((event: string, ...args: unknown[]) => {
      if (event === 'error' && (args[0] as NodeJS.ErrnoException)?.code === 'ENOENT') return emit('error', new BlobNotFound(key));
      return emit(event, ...args);
    }) as typeof s.emit;
    return s;
  }

  async write(key: string, parts: readonly Uint8Array[]): Promise<void> {
    const dest = this.path(key);
    await mkdir(dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    const fh = await open(tmp, 'w', 0o640);
    try {
      for (const p of parts) await fh.write(p);
      await fh.sync();
    } catch (err) {
      await fh.close();
      await rm(tmp, { force: true });
      throw err;
    }
    await fh.close();
    await rename(tmp, dest);
  }

  async remove(key: string): Promise<void> {
    try {
      await unlink(this.path(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}
