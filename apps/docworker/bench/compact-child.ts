// One compaction job in a fresh process (bench/run.ts spawns it so peak RSS is the compactor's alone).
// argv: <databaseUrl> <blobDir> <pageId> <store blob|pg>. Prints one JSON line.
import { createLogger, createPool } from '@linorahq/server-common';
import { BlobStore } from '../src/blob.ts';
import { compactPage } from '../src/compactor/compact.ts';
import { SnapshotWriter } from '../src/compactor/writes.ts';
import { Store } from '../src/store.ts';

const [url, blobDir, pageId, kind] = process.argv.slice(2);
const sql = createPool({ url, name: 'bench.compactor', max: 2, log: createLogger({ name: 'bench', level: 'silent' }) });
const blobs = new BlobStore(blobDir);
const rssBefore = process.memoryUsage.rss();
const res = await compactPage(new Store(sql, blobs, 2 ** 31), new SnapshotWriter(sql, blobs, kind === 'pg' ? 'pg' : 'blob'), pageId);
const maxRss = process.resourceUsage().maxRSS * 1024;
await sql.end({ timeout: 5 });
process.stdout.write(JSON.stringify({ ...res, rssBeforeMb: rssBefore / 1048576, maxRssMb: maxRss / 1048576 }) + '\n');
