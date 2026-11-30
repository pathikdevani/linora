// Cleanup jobs run by one compactor at a time (transaction-scoped advisory lock), each run bounded so no
// statement holds locks for long (ADR 0010, doc-workers.md):
//  - journal rows and snapshots of pages deleted (or whose file was deleted) more than DELETED_GRACE_DAYS ago;
//  - expired sessions.
// Blob files of deleted snapshot rows are removed after the commit.

import type { Sql } from '@linorahq/server-common';
import { structKeyOf, type AnyBlobStore } from '../blob.ts';

const LOCK_KEY = 0x63660701; // fixed key (ADR 0701); every compactor uses the same one
export const DELETED_GRACE_DAYS = 30;
const BATCH = 10_000;

export interface CleanupResult {
  ran: boolean;
  journalRows: number;
  snapshots: number;
  sessions: number;
}

export async function runCleanup(sql: Sql, blobs: AnyBlobStore, graceDays = DELETED_GRACE_DAYS): Promise<CleanupResult> {
  const blobKeys: string[] = [];
  const res = await sql.begin(async (tx) => {
    const [lock] = await tx<{ ok: boolean }[]>`select pg_try_advisory_xact_lock(${LOCK_KEY}) as ok`;
    if (!lock.ok) return { ran: false, journalRows: 0, snapshots: 0, sessions: 0 };
    const dead = await tx<{ id: string }[]>`
      select p.id::text as id from pages p join files f on f.id = p.file_id
       where (p.deleted_at < now() - make_interval(days => ${graceDays}))
          or (f.deleted_at < now() - make_interval(days => ${graceDays}))
       limit 1000`;
    const ids = dead.map((d) => d.id);
    let journalRows = 0;
    let snapshots = 0;
    if (ids.length) {
      const j = await tx`
        delete from page_ops where ctid in (
          select ctid from page_ops where page_id = any(${ids}::uuid[]) limit ${BATCH})`;
      journalRows = j.count;
      const s = await tx<{ blob_key: string | null }[]>`
        delete from page_snapshots where (page_id, seq) in (
          select page_id, seq from page_snapshots where page_id = any(${ids}::uuid[]) limit ${BATCH})
        returning blob_key`;
      snapshots = s.length;
      for (const r of s) if (r.blob_key) blobKeys.push(r.blob_key, structKeyOf(r.blob_key));
      await tx`delete from compaction_leases where page_id = any(${ids}::uuid[])`;
    }
    // by primary key: the compactor's role may read only (token_hash, expires_at) of sessions (SR-07)
    const sess = await tx`
      delete from sessions where token_hash in (select token_hash from sessions where expires_at < now() limit ${BATCH})`;
    return { ran: true, journalRows, snapshots, sessions: sess.count };
  });
  for (const k of blobKeys) await blobs.remove(k);
  return res;
}
