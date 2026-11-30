// Snapshot blob keys. The stores themselves (local directory or S3-compatible bucket, three calls: read, write,
// remove) live in @linorahq/server-common (blob/, ADR 0308) and are shared with the API and realtime.
// Keys are relative paths like "pages/<pageId>/<seq>.snap.gz"; both stores refuse anything else.

import { LocalBlobStore } from '@linorahq/server-common';

export type { BlobStore as AnyBlobStore } from '@linorahq/server-common';

/** A local-directory blob store (tests, single host). Production picks the store with createBlobStore (ADR 0308). */
export class BlobStore extends LocalBlobStore {}

/** Blob keys of a snapshot and its structure section (realtime derives .struct.gz from .snap.gz). */
export function snapshotKeys(pageId: string, seq: number): { snap: string; struct: string } {
  const base = `pages/${pageId}/${seq}`;
  return { snap: `${base}.snap.gz`, struct: `${base}.struct.gz` };
}

/** Structure key for a stored snapshot blob key (same rule as apps/realtime). */
export function structKeyOf(blobKey: string): string {
  return blobKey.endsWith('.snap.gz') ? blobKey.slice(0, -'.snap.gz'.length) + '.struct.gz' : `${blobKey}.struct.gz`;
}
