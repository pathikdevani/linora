// Blob stores (ADR 0308): `createBlobStore(cfg.server.blob)` picks a local directory or an S3-compatible bucket.
import { LocalBlobStore, type BlobStore } from './store.ts';
import { S3BlobStore, type S3Config } from './s3.ts';

export * from './store.ts';
export * from './s3.ts';
export * from './sigv4.ts';

export type BlobConfig = { kind: 'local'; dir: string } | { kind: 's3'; s3: S3Config };

export function createBlobStore(cfg: BlobConfig): BlobStore {
  return cfg.kind === 's3' ? new S3BlobStore(cfg.s3) : new LocalBlobStore(cfg.dir);
}
