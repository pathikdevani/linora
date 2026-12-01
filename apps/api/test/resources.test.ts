// Projects, members, files, pages, audit log, snapshot download.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import v8 from 'node:v8';
import { runInNewContext } from 'node:vm';
import { AUTH_CHANNEL, FILE_CHANNEL, parseAuthEvent, parseFileEvent, type AuthEvent, type FileEvent } from '@linorahq/server-common';
import { MAX_PAGES_PER_FILE, SNAPSHOT_CHUNK_BYTES } from '@linorahq/shared';
import { request } from 'node:http';
import { Client, addMember, dbSkip, eventually, newProjectWithFile, newUser, startStack } from './support/harness.ts';

/** GET without transparent decompression (fetch always inflates gzip); optional slow reader that only counts. */
function rawGet(url: string, cookie: string, delayMs = 0): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer; bytes: number }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers: { cookie } }, (res) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (c: Buffer) => {
        bytes += c.length;
        if (!delayMs) chunks.push(c);
        if (delayMs) {
          res.pause();
          setTimeout(() => res.resume(), delayMs);
        }
      });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks), bytes }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

test('projects: create, list, rename, delete (soft) with audit and linora_auth', { skip: dbSkip }, async () => {
  const s = await startStack();
  const events: AuthEvent[] = [];
  const sub = await s.db.sql.listen(AUTH_CHANNEL, (p) => events.push(parseAuthEvent(p)!));
  try {
    const u = await newUser(s.base);
    const p = await u.post('/v1/projects', { name: 'Design system' });
    assert.equal(p.status, 200);
    assert.equal(p.body.role, 'owner');
    const ren = await u.patch(`/v1/projects/${p.body.id}`, { name: 'DS' });
    assert.equal(ren.body.name, 'DS');
    assert.equal((await u.get('/v1/projects')).body[0].name, 'DS');
    assert.equal((await u.del(`/v1/projects/${p.body.id}`)).status, 204);
    assert.equal((await u.get('/v1/projects')).body.length, 0);
    assert.equal((await u.get(`/v1/projects/${p.body.id}/files`)).status, 404);
    const actions = (await s.db.sql`select action from audit_log where project_id = ${p.body.id} order by id`).map((r) => r.action);
    assert.deepEqual(actions, ['project.create', 'project.delete']);
    await eventually(async () => events.some((e) => e.kind === 'project_deleted' && e.projectId === p.body.id));
    // Validation: unknown fields and empty names are rejected
    assert.equal((await u.post('/v1/projects', { name: 'x', owner: 'me' })).status, 400);
    assert.equal((await u.post('/v1/projects', { name: '' })).status, 400);
  } finally {
    await sub.unlisten();
    await s.stop();
  }
});

test('members: add by email, change role, remove; last owner protected; audit + linora_auth; access follows role', { skip: dbSkip }, async () => {
  const s = await startStack();
  const events: AuthEvent[] = [];
  const sub = await s.db.sql.listen(AUTH_CHANNEL, (p) => events.push(parseAuthEvent(p)!));
  try {
    const owner = await newUser(s.base, 'Owner');
    const bob = await newUser(s.base, 'Bob');
    const { projectId, fileId } = await newProjectWithFile(owner);
    assert.equal((await bob.get(`/v1/files/${fileId}`)).status, 404);
    const add = await owner.post(`/v1/projects/${projectId}/members`, { email: bob.email.toUpperCase(), role: 'viewer' });
    assert.equal(add.status, 200);
    assert.equal(add.body.user.id, bob.userId);
    assert.equal((await owner.post(`/v1/projects/${projectId}/members`, { email: bob.email, role: 'viewer' })).status, 409);
    assert.equal((await owner.post(`/v1/projects/${projectId}/members`, { email: 'nobody@example.com', role: 'viewer' })).status, 404);
    // The negative membership cached before the add is dropped (member_added), so Bob sees the file now.
    assert.equal((await bob.get(`/v1/files/${fileId}`)).body.role, 'viewer');
    assert.equal((await bob.post(`/v1/projects/${projectId}/files`, { name: 'x' })).status, 403);
    assert.equal((await owner.patch(`/v1/projects/${projectId}/members/${bob.userId}`, { role: 'editor' })).body.role, 'editor');
    assert.equal((await bob.post(`/v1/projects/${projectId}/files`, { name: 'x' })).status, 200);
    // Last owner cannot be demoted or removed; with two owners one can leave.
    assert.equal((await owner.patch(`/v1/projects/${projectId}/members/${owner.userId}`, { role: 'editor' })).status, 409);
    assert.equal((await owner.del(`/v1/projects/${projectId}/members/${owner.userId}`)).status, 409);
    await owner.patch(`/v1/projects/${projectId}/members/${bob.userId}`, { role: 'owner' });
    assert.equal((await bob.patch(`/v1/projects/${projectId}/members/${owner.userId}`, { role: 'viewer' })).status, 200);
    assert.equal((await bob.del(`/v1/projects/${projectId}/members/${owner.userId}`)).status, 204);
    assert.equal((await owner.get(`/v1/files/${fileId}`)).status, 404);
    const members = await bob.get(`/v1/projects/${projectId}/members`);
    assert.deepEqual(members.body.map((m: { role: string }) => m.role), ['owner']);
    const audit = await bob.get(`/v1/projects/${projectId}/audit`);
    assert.deepEqual(audit.body.entries.map((e: { action: string }) => e.action), ['member.remove', 'member.role', 'member.role', 'member.role', 'member.add', 'project.create']);
    assert.deepEqual(audit.body.entries[3].detail, { from: 'viewer', to: 'editor' });
    assert.deepEqual(audit.body.entries[1].detail, { from: 'owner', to: 'viewer' });
    await eventually(async () => events.some((e) => e.kind === 'member_removed' && e.userId === owner.userId) && events.some((e) => e.kind === 'role_changed' && e.role === 'editor') && events.some((e) => e.kind === 'member_added'));
  } finally {
    await sub.unlisten();
    await s.stop();
  }
});

test('audit log pages with opaque cursors and is owner-only', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const { projectId } = await newProjectWithFile(u);
    await s.db.sql`insert into audit_log (project_id, actor_id, action, target) select ${projectId}, ${u.userId}, 'member.add', g::text from generate_series(1, 150) g`;
    const p1 = await u.get(`/v1/projects/${projectId}/audit`);
    assert.equal(p1.body.entries.length, 100);
    assert.ok(p1.body.nextCursor);
    const p2 = await u.get(`/v1/projects/${projectId}/audit?cursor=${p1.body.nextCursor}`);
    assert.equal(p2.body.entries.length, 51);
    assert.equal(p2.body.nextCursor, null);
    assert.ok(p2.body.entries[0].id < p1.body.entries[99].id);
    assert.equal((await u.get(`/v1/projects/${projectId}/audit?cursor=!!`)).status, 400);
    assert.equal((await u.get(`/v1/projects/${projectId}/audit?limit=5`)).status, 400);
  } finally {
    await s.stop();
  }
});

test('files and pages: create with an empty snapshot, order, rename, reorder, delete, limits, linora_file events', { skip: dbSkip }, async () => {
  const s = await startStack();
  const fileEvents: FileEvent[] = [];
  const sub = await s.db.sql.listen(FILE_CHANNEL, (p) => fileEvents.push(parseFileEvent(p)!));
  try {
    const u = await newUser(s.base);
    const { projectId, fileId, pageId } = await newProjectWithFile(u);
    const [snap] = await s.db.sql`select seq, node_count, rules_version, content_hash, stored_bytes from page_snapshots where page_id = ${pageId}`;
    assert.equal(Number(snap.seq), 0);
    assert.equal(snap.node_count, 1);
    const chunks = await s.db.sql`select part from page_snapshot_chunks where page_id = ${pageId} order by part`;
    assert.deepEqual(chunks.map((c) => c.part), [0, 1]);

    const p2 = await u.post(`/v1/files/${fileId}/pages`, { name: 'Two' });
    const p3 = await u.post(`/v1/files/${fileId}/pages`, { name: 'Between', afterPageId: pageId });
    assert.equal(p3.status, 200);
    let pages = (await u.get(`/v1/files/${fileId}`)).body.pages;
    assert.deepEqual(pages.map((p: { name: string }) => p.name), ['Page 1', 'Between', 'Two']);
    // Move "Two" first, then after "Page 1"
    await u.patch(`/v1/files/${fileId}/pages/${p2.body.id}`, { afterPageId: null });
    pages = (await u.get(`/v1/files/${fileId}`)).body.pages;
    assert.deepEqual(pages.map((p: { name: string }) => p.name), ['Two', 'Page 1', 'Between']);
    const moved = await u.patch(`/v1/files/${fileId}/pages/${p2.body.id}`, { afterPageId: pageId, name: 'Second' });
    assert.equal(moved.body.name, 'Second');
    pages = (await u.get(`/v1/files/${fileId}`)).body.pages;
    assert.deepEqual(pages.map((p: { name: string }) => p.name), ['Page 1', 'Second', 'Between']);
    assert.equal((await u.patch(`/v1/files/${fileId}/pages/${p2.body.id}`, { afterPageId: p2.body.id })).status, 400);
    assert.equal((await u.post(`/v1/files/${fileId}/pages`, { name: 'x', afterPageId: crypto.randomUUID() })).status, 400);
    // Delete: a file keeps one page
    await u.del(`/v1/files/${fileId}/pages/${p2.body.id}`);
    await u.del(`/v1/files/${fileId}/pages/${p3.body.id}`);
    assert.equal((await u.del(`/v1/files/${fileId}/pages/${pageId}`)).status, 409);
    assert.equal((await u.get(`/v1/files/${fileId}/pages/${p3.body.id}/snapshot`)).status, 404);
    // Page cap
    await s.db.sql`insert into pages (file_id, name, sort_key) select ${fileId}, 'p' || g, 'b' || lpad(g::text, 4, '0') from generate_series(1, ${MAX_PAGES_PER_FILE - 1}) g`;
    assert.equal((await u.post(`/v1/files/${fileId}/pages`, { name: 'too many' })).status, 409);
    // Files: rename, list, delete
    assert.equal((await u.patch(`/v1/files/${fileId}`, { name: 'Renamed' })).body.name, 'Renamed');
    assert.equal((await u.get(`/v1/projects/${projectId}/files`)).body[0].name, 'Renamed');
    assert.equal((await u.del(`/v1/files/${fileId}`)).status, 204);
    assert.equal((await u.get(`/v1/files/${fileId}`)).status, 404);
    assert.equal((await u.get(`/v1/projects/${projectId}/files`)).body.length, 0);
    const actions = (await s.db.sql`select action from audit_log where project_id = ${projectId} order by id`).map((r) => r.action);
    assert.deepEqual(actions, ['project.create', 'page.delete', 'page.delete', 'file.delete']);
    await eventually(async () => fileEvents.filter((e) => e.event === 'pages_changed').length >= 6 && fileEvents.some((e) => e.event === 'file_renamed'));
  } finally {
    await sub.unlisten();
    await s.stop();
  }
});

test('snapshot: gzip passthrough, ETag/304, PG chunks streamed with bounded memory, blob store', { skip: dbSkip }, async () => {
  const blobDir = mkdtempSync(join(tmpdir(), 'linora-blobs-'));
  mkdirSync(join(blobDir, 'pages'), { recursive: true });
  const s = await startStack({ env: { LINORA_BLOB_DIR: blobDir } });
  try {
    const u = await newUser(s.base);
    const { fileId, pageId } = await newProjectWithFile(u);
    const path = `/v1/files/${fileId}/pages/${pageId}/snapshot`;
    // Empty snapshot as stored (raw gzip bytes, not inflated by us)
    const cookie = `linora_session=${u.cookies.get('linora_session')}`;
    const raw = await rawGet(s.base + path, cookie);
    assert.equal(raw.headers['content-encoding'], 'gzip');
    assert.equal(raw.headers['x-linora-seq'], '0');
    assert.equal(gunzipSync(raw.body).subarray(0, 4).toString(), 'CFPS');
    const etag = raw.headers.etag as string;
    assert.equal((await u.get(path, { 'if-none-match': etag })).status, 304);
    // the URL serves the newest snapshot: browsers must revalidate, never keep an old seq (ADR 0311)
    assert.equal(raw.headers['cache-control'], 'private, no-cache');

    // A 5.5 MiB snapshot in PG chunks
    const payload = randomBytes(5.5 * SNAPSHOT_CHUNK_BYTES);
    const gz = gzipSync(payload, { level: 0 });
    await s.db.sql`insert into page_snapshots (page_id, seq, format, codec, rules_version, node_count, raw_bytes, stored_bytes, struct_bytes, blob_key, content_hash)
      values (${pageId}, 7, 1, 1, 1, 1, ${payload.length}, ${gz.length}, 0, null, ${createHash('sha256').update(payload).digest()})`;
    for (let i = 0, idx = 0; i < gz.length; i += SNAPSHOT_CHUNK_BYTES, idx++) {
      await s.db.sql`insert into page_snapshot_chunks (page_id, seq, part, idx, data) values (${pageId}, 7, 0, ${idx}, ${gz.subarray(i, i + SNAPSHOT_CHUNK_BYTES)})`;
    }
    const r = await u.get(path);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-linora-seq'), '7');
    assert.ok(Buffer.from(r.raw).equals(payload));

    // Bounded memory: 16 concurrent downloads with slow readers (5 ms per chunk, so the server has to wait for each socket
    // to drain) hold a few 128 KiB slices each, never a whole chunk or snapshot. Measured as LIVE ArrayBuffer bytes: a full
    // GC before every sample, with V8's concurrent ArrayBuffer sweeping off so that the GC frees dead backing stores at
    // once. Without that, `arrayBuffers` also counts garbage that waits for a background sweeper thread, and serving a
    // download allocates about 4 bytes per byte served (socket reads, the driver's message buffer and its copy, the
    // client's reads). So the old reading (no GC, sampled every 5 ms) measured GC and sweeper timing, not the stream: 0.8-2.0
    // MiB per download on macOS and 1.8-3.1 MiB on Linux CI runners, against a 1.5 MiB bound. Live, per download: 0.18-0.33
    // MiB on both platforms; buffering whole snapshots measures 5.6 MiB and ignoring backpressure 1.3-2.8 MiB. Hence a
    // bound of one chunk (1 MiB). A first, unmeasured round brings connections and sockets to their steady state: the
    // download above leaves buffers that are freed during the next round, which pushed every sample below a baseline
    // taken before it (a peak of 0). The floor below fails such a measurement instead of passing it.
    const measureLive = async () => {
      v8.setFlagsFromString('--no-concurrent-array-buffer-sweeping');
      v8.setFlagsFromString('--expose-gc');
      const gc = runInNewContext('gc') as () => void;
      const downloads = () =>
        Promise.all(Array.from({ length: 16 }, async () => {
          const res = await rawGet(s.base + path, cookie, 5);
          assert.equal(res.bytes, gz.length);
        }));
      try {
        await downloads(); // warm-up, unmeasured
        gc();
        const before = process.memoryUsage().arrayBuffers;
        let peak = 0;
        let samples = 0;
        const timer = setInterval(() => {
          gc();
          samples++;
          peak = Math.max(peak, process.memoryUsage().arrayBuffers - before);
        }, 20);
        try {
          await downloads();
        } finally {
          clearInterval(timer);
        }
        return { peak, samples };
      } finally {
        v8.setFlagsFromString('--concurrent-array-buffer-sweeping');
      }
    };
    const { peak, samples } = await measureLive();
    const perDownload = peak / 16;
    console.log(`snapshot streaming: live peak ${(peak / 2 ** 20).toFixed(1)} MiB for 16 slow downloads (client+server in one process) = ${(perDownload / 2 ** 20).toFixed(2)} MiB each, ${samples} samples`);
    assert.ok(samples >= 5, `only ${samples} samples during the downloads`);
    assert.ok(peak >= 16 * 64 * 1024, `the samples did not see the downloads in flight (peak ${peak})`);
    assert.ok(perDownload < SNAPSHOT_CHUNK_BYTES, `per-download ${perDownload}`);

    // Blob store
    const blob = gzipSync(Buffer.from('CFPS-blob-snapshot'));
    writeFileSync(join(blobDir, 'pages', `${pageId}.snap.gz`), blob);
    await s.db.sql`insert into page_snapshots (page_id, seq, format, codec, rules_version, node_count, raw_bytes, stored_bytes, struct_bytes, blob_key, content_hash)
      values (${pageId}, 9, 1, 1, 1, 1, 18, ${blob.length}, 0, ${`pages/${pageId}.snap.gz`}, ${Buffer.alloc(32)})`;
    const b = await u.get(path);
    assert.equal(b.headers.get('x-linora-seq'), '9');
    assert.equal(Buffer.from(b.raw).toString(), 'CFPS-blob-snapshot');
    // A blob key escaping the blob dir is never served
    await s.db.sql`insert into page_snapshots (page_id, seq, format, codec, rules_version, node_count, raw_bytes, stored_bytes, struct_bytes, blob_key, content_hash)
      values (${pageId}, 10, 1, 1, 1, 1, 1, 1, 0, '../../etc/passwd', ${Buffer.alloc(32)})`;
    assert.equal((await u.get(path)).status, 500);
  } finally {
    await s.stop();
    rmSync(blobDir, { recursive: true, force: true });
  }
});

test('response DTOs match the route schemas (validateResponses is on in tests)', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    assert.equal(s.cfg.validateResponses, true);
    const u = await newUser(s.base);
    const v = await newUser(s.base);
    const { projectId, fileId } = await newProjectWithFile(u);
    await addMember(u, projectId, v.email, 'editor');
    for (const path of ['/v1/me', '/v1/projects', `/v1/projects/${projectId}/members`, `/v1/projects/${projectId}/files`, `/v1/files/${fileId}`, `/v1/projects/${projectId}/audit`, '/v1/tokens']) {
      const r = await u.get(path);
      assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
    }
    const rt = await u.post('/v1/realtime/token', { fileId });
    assert.equal(rt.status, 200);
    assert.match(rt.body.url, /^ws:\/\/127\.0\.0\.1:9\/v1\/realtime\?file=/);
    assert.ok(new Client(s.base));
  } finally {
    await s.stop();
  }
});
