// Security review 2026-11 fixes in the realtime tier (docs/security/review-2026-11.md):
// SR-03 big id lists (owner re-scan instead of a 17 B/id summary; per-user id budget) and SR-10 (a reconnect does
// not refill a depleted bucket), SR-04 (open sockets are re-checked against the database, also after a LISTEN
// reconnect, and every LINORA_REALTIME_RECHECK_S, for sessions, PATs, disabled users and deleted files/projects), SR-05
// (PROXY v2 / X-Forwarded-For only from trusted proxies), SR-16 (structure inflation cap), SR-24 (subscribe needs
// files:read). Runs under the least-privilege linora_realtime role where the DB is involved.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashSecret, patCredentialId, sessionCredentialId } from '@linorahq/server-common';
import { databaseUnavailable } from '@linorahq/server-common/testing';
import { MsgTag, NodeKind, OpKind, REALTIME_PATH, ROOT_ID, Reject, USER_IDS_PER_SEC, encodeMsg, makeNodeId } from '@linorahq/shared';
import { parseCidrs } from '../src/net.ts';
import { Client, addMember, connect, key, mintToken, seedTenant, sleep, startHarness, type Harness, type Tenant } from './helpers.ts';

const skip = await databaseUnavailable();
/** packages/doc rules.ts: ids + block nodes per batch (SR-03). */
const MAX_BATCH_EXTRAS = 1_048_576;

function metric(h: Harness, name: string): number {
  let sum = 0;
  for (const line of h.server.metrics().split('\n')) if (line.startsWith(name + '{')) sum += Number(line.slice(line.lastIndexOf(' ') + 1));
  return sum;
}

/** A browser session row for the tenant's user; returns its credential id (`sid`). */
async function session(h: Harness, t: Tenant): Promise<{ sid: string; hash: Buffer }> {
  const hash = hashSecret(randomBytes(32).toString('base64url'));
  await h.db.sql`insert into sessions (token_hash, user_id, csrf_secret, expires_at) values (${hash}, ${t.userId}, ${randomBytes(16)}, now() + interval '1 day')`;
  return { sid: sessionCredentialId(hash), hash };
}

/** A personal access token row for the tenant's user (`projectIds` empty = all its projects); returns its id. */
async function pat(h: Harness, t: Tenant, projectIds: string[] = []): Promise<string> {
  const [r] = await h.db.sql<{ id: string }[]>`
    insert into api_tokens (user_id, name, token_hash, scopes, project_ids)
    values (${t.userId}, 'pat', ${hashSecret(`linora_pat_${randomBytes(24).toString('base64url')}`)}, ${['files:read', 'files:write']}::text[], ${projectIds}::uuid[])
    returning id`;
  return r.id;
}

/** Polls until the socket is closed or `ms` pass. */
async function closedWithin(c: Client, ms: number): Promise<Client['closed']> {
  const until = Date.now() + ms;
  while (!c.closed && Date.now() < until) await sleep(25);
  return c.closed;
}

describe('SR-04: open sockets are re-checked against the database', { skip: skip ?? false }, () => {
  let h: Harness;
  before(async () => {
    const probe = await startHarness({}, {});
    const db = probe.db;
    await probe.server.close();
    // the same database, now as the linora_realtime tier login (migration 0003 grants)
    h = await startHarness({}, { db, databaseUrl: (await db.tierLogins()).realtime });
    (h as { close: () => Promise<void> }).close = async () => {
      await h.server.close();
      await db.drop();
    };
  });
  after(async () => {
    await h?.close();
  });

  test('a logged-out session, a removed member and a lowered role are caught without any NOTIFY', async () => {
    const t = await seedTenant(h.db, 'editor');
    const s1 = await session(h, t);
    const gone = await Client.connect(h.url(t.fileId), mintToken(h.ring, t, { sid: s1.sid }));
    await gone.hello();
    const m = await addMember(h.db, t, 'editor');
    const removed = await connect(h, m, { sid: (await session(h, m)).sid });
    const d = await addMember(h.db, t, 'editor');
    const down = await connect(h, d, { sid: (await session(h, d)).sid });
    const { room } = await down.subscribe(t.pageId);
    const ok = await connect(h, t, { sid: (await session(h, t)).sid });
    assert.equal(await h.server.recheck(), 0, 'nothing to do while everything is valid');
    await h.db.sql`delete from sessions where token_hash = ${s1.hash}`;
    await h.db.sql`delete from project_members where project_id = ${m.projectId} and user_id = ${m.userId}`;
    await h.db.sql`update project_members set role = 'viewer' where project_id = ${d.projectId} and user_id = ${d.userId}`;
    assert.equal(await h.server.recheck(), 3);
    await sleep(200);
    assert.equal(gone.closed?.code, 4001);
    assert.equal(removed.closed?.code, 4003);
    assert.ok(removed.inbox.some((x) => x.kind === 'text' && x.msg.type === 'file_event' && x.msg.event === 'access_revoked'));
    assert.equal(down.closed, null);
    down.sendOps(room, 1, [{ k: OpKind.CREATE, id: makeNodeId(down.clientId, 1), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a0', props: [] }]);
    assert.equal((await down.text('error')).code, 'read_only', 'downgraded to viewer');
    assert.equal(ok.closed, null);
    for (const c of [down, ok]) await c.close();
  });

  test('a revoked, expired or re-scoped PAT, a disabled user and a deleted file or project are caught without any NOTIFY', async () => {
    const t = await seedTenant(h.db, 'editor');
    const revoked = await pat(h, t);
    const expired = await pat(h, t);
    const scoped = await pat(h, t, [t.projectId]);
    const valid = await pat(h, t, [t.projectId]);
    const sock = new Map<string, Client>();
    for (const id of [revoked, expired, scoped, valid]) sock.set(id, await connect(h, t, { sid: patCredentialId(id) }));
    const d = await addMember(h.db, t, 'editor');
    const disabled = await connect(h, d, { sid: (await session(h, d)).sid });
    const f = await seedTenant(h.db, 'editor');
    const fileGone = await connect(h, f, { sid: (await session(h, f)).sid });
    const p = await seedTenant(h.db, 'editor');
    const projectGone = await connect(h, p, { sid: (await session(h, p)).sid });
    assert.equal(await h.server.recheck(), 0, 'nothing to do while everything is valid (a PAT scoped to the project included)');
    await h.db.sql`update api_tokens set revoked_at = now() where id = ${revoked}`;
    await h.db.sql`update api_tokens set expires_at = now() - interval '1 second' where id = ${expired}`;
    await h.db.sql`update api_tokens set project_ids = ${[randomUUID()]}::uuid[] where id = ${scoped}`;
    await h.db.sql`update users set disabled_at = now() where id = ${d.userId}`;
    await h.db.sql`update files set deleted_at = now() where id = ${f.fileId}`;
    await h.db.sql`update projects set deleted_at = now() where id = ${p.projectId}`;
    assert.equal(await h.server.recheck(), 6);
    for (const [what, c] of [['revoked PAT', sock.get(revoked)!], ['expired PAT', sock.get(expired)!], ['PAT scoped to another project', sock.get(scoped)!], ['disabled user', disabled]] as const) {
      assert.equal((await closedWithin(c, 2000))?.code, 4001, what);
    }
    for (const [what, c] of [['deleted file', fileGone], ['deleted project', projectGone]] as const) {
      assert.equal((await closedWithin(c, 2000))?.code, 4003, what);
      assert.ok(c.inbox.some((x) => x.kind === 'text' && x.msg.type === 'file_event' && x.msg.event === 'file_deleted'), `${what}: file_event`);
    }
    assert.equal(sock.get(valid)!.closed, null, 'the valid PAT keeps its socket');
    await sock.get(valid)!.close();
  });

  test('the periodic re-check (LINORA_REALTIME_RECHECK_S) closes a socket whose session expired, with no NOTIFY and no LISTEN', { timeout: 30_000 }, async () => {
    // a second instance on the same database and login: re-check every second and no LISTEN connection, so only the
    // timer can notice
    const h2 = await startHarness({ recheckS: 1 }, { db: h.db, databaseUrl: h.cfg.server.databaseUrl, listen: false });
    try {
      const t = await seedTenant(h.db, 'editor');
      const s = await session(h2, t);
      const c = await connect(h2, t, { sid: s.sid });
      await sleep(1500); // at least one periodic re-check while the session is valid
      assert.equal(c.closed, null, 'a valid session is left alone');
      const r0 = metric(h2, 'linora_rt_recheck_closes_total');
      await h.db.sql`update sessions set expires_at = now() - interval '1 second' where token_hash = ${s.hash}`;
      assert.equal((await closedWithin(c, 3000))?.code, 4001, 'closed by the next periodic re-check');
      assert.equal(metric(h2, 'linora_rt_recheck_closes_total') - r0, 1, 'counted as a re-check close');
    } finally {
      await h2.close();
    }
  });

  test('a LISTEN reconnect (events may have been lost) triggers a re-check', { timeout: 60_000 }, async () => {
    const t = await seedTenant(h.db, 'editor');
    const s = await session(h, t);
    const c = await Client.connect(h.url(t.fileId), mintToken(h.ring, t, { sid: s.sid }));
    await c.hello();
    // the logout's NOTIFY is "lost": the row goes away while nobody listens
    await h.db.sql`delete from sessions where token_hash = ${s.hash}`;
    const killed = await h.db.sql`
      select pg_terminate_backend(pid) from pg_stat_activity
       where datname = current_database() and query ilike 'listen%'`;
    assert.ok(killed.length >= 1, 'found the LISTEN connection');
    const until = Date.now() + 20_000;
    while (!c.closed && Date.now() < until) await sleep(100);
    assert.equal(c.closed?.code, 4001, 'closed after the LISTEN connection came back');
  });
});

describe('SR-03, SR-05, SR-10, SR-16, SR-24', { skip: skip ?? false }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness({}, { maxStructureBytes: 1 << 20 });
  });
  after(async () => {
    await h?.close();
  });

  /** Raw upgrade with an optional PROXY v2 header (IPv4 source) and X-Forwarded-For; resolves the status. */
  function rawUpgrade(fileId: string, token: string, o: { proxySrc?: string; xff?: string } = {}): Promise<{ status: number; close: () => void }> {
    return new Promise((resolve, reject) => {
      const s = tcpConnect(h.server.port, '127.0.0.1');
      s.on('error', reject);
      s.once('connect', () => {
        if (o.proxySrc) {
          const hdr = Buffer.alloc(16 + 12);
          Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]).copy(hdr, 0);
          hdr[12] = 0x21; // v2, PROXY
          hdr[13] = 0x11; // TCP over IPv4
          hdr.writeUInt16BE(12, 14);
          Buffer.from(o.proxySrc.split('.').map(Number)).copy(hdr, 16);
          Buffer.from([127, 0, 0, 1]).copy(hdr, 20);
          hdr.writeUInt16BE(40000, 24);
          hdr.writeUInt16BE(h.server.port, 26);
          s.write(hdr);
        }
        s.write(
          `GET ${REALTIME_PATH}?file=${fileId} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n` +
            `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Protocol: linora.v1, linora-rt.${token}\r\n${o.xff ? `X-Forwarded-For: ${o.xff}\r\n` : ''}\r\n`,
        );
      });
      let buf = '';
      s.on('data', (d) => {
        buf += d.toString('latin1');
        if (buf.includes('\r\n')) resolve({ status: Number(buf.slice(9, 12)), close: () => s.destroy() });
      });
    });
  }

  test('SR-05: a PROXY v2 header from an untrusted peer does not change the per-IP cap key', async () => {
    const h2 = await startHarness({ maxConnPerIp: 2 }, { db: h.db });
    const old = h;
    h = h2;
    try {
      const t = await seedTenant(h.db, 'editor');
      const socks = [];
      for (const ip of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) socks.push(await rawUpgrade(t.fileId, mintToken(h.ring, t), { proxySrc: ip }));
      assert.deepEqual(socks.map((x) => x.status), [101, 101, 429], 'all three count as 127.0.0.1 (cap 2)');
      for (const x of socks) x.close();
    } finally {
      h = old;
      await h2.server.close();
    }
  });

  test('SR-05: from a trusted proxy, the PROXY v2 source and the rightmost untrusted X-Forwarded-For hop count', async () => {
    const h2 = await startHarness({ maxConnPerIp: 2, trustedProxies: parseCidrs('127.0.0.1') }, { db: h.db });
    const old = h;
    try {
      const t = await seedTenant(h.db, 'editor');
      h = h2;
      const a = [];
      for (const ip of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) a.push(await rawUpgrade(t.fileId, mintToken(h.ring, t), { proxySrc: ip }));
      assert.deepEqual(a.map((x) => x.status), [101, 101, 101], 'three distinct client addresses');
      const b = [];
      for (let i = 0; i < 3; i++) b.push(await rawUpgrade(t.fileId, mintToken(h.ring, t), { xff: `198.51.100.${i}, 198.51.100.9` }));
      assert.deepEqual(b.map((x) => x.status), [101, 101, 429], 'the rightmost untrusted hop (198.51.100.9) is the client; the spoofable left part is ignored');
      for (const x of [...a, ...b]) x.close();
    } finally {
      h = old;
      await h2.server.close();
    }
  });

  test('SR-24: subscribe needs files:read', async () => {
    const t = await seedTenant(h.db, 'editor');
    const c = await connect(h, t, { scp: ['files:write'] });
    await assert.rejects(c.subscribe(t.pageId), (e: Error & { code?: string }) => e.code === 'forbidden');
    await c.close();
  });

  test('SR-03: a DELETE of 100k ids is re-scanned on the owner (header-only summary) with the right verdicts', { timeout: 60_000 }, async () => {
    const t = await seedTenant(h.db, 'editor');
    const c = await connect(h, t);
    const { room } = await c.subscribe(t.pageId);
    c.sendOps(room, 1, [{ k: OpKind.CREATE, id: makeNodeId(c.clientId, 1), kind: NodeKind.RECT, parent: ROOT_ID, key: key(1), props: [] }]);
    await c.ack(room, 1);
    const ids = [makeNodeId(c.clientId, 1), ...Array.from({ length: 100_000 }, (_, i) => makeNodeId(c.clientId, 1000 + i))];
    const r0 = metric(h, 'linora_rt_owner_rescans_total');
    c.sendOps(room, 2, [{ k: OpKind.DELETE, ids }, { k: OpKind.DELETE, ids: [makeNodeId(c.clientId, 5)] }]);
    const ack = await c.ack(room, 2, 20_000);
    assert.ok(ack.seq > 0, 'the DELETE of the existing node was accepted (missing ids are skipped)');
    assert.deepEqual(ack.rejected, [{ index: 1, reason: Reject.NODE_MISSING }]);
    assert.equal(metric(h, 'linora_rt_owner_rescans_total') - r0, 1);
    await c.close();
  });

  test('SR-03 + SR-10: node ids are charged per user (not as one op), and reconnecting does not refill the bucket', { timeout: 60_000 }, async (ctx) => {
    // The per-user id bucket (rate R, debt allowed) refills from three N-id batches about 0.5 s after the third, about
    // as long as a slow reconnect, so the outcome is asserted only where it follows from the rate. From a full bucket
    // (<= R at the first batch), three accepted batches keep it below zero until (3N - R) / R s after the first one
    // was sent; every batch below is sent and answered inside that window or the attempt proves nothing either way and
    // is repeated with a new user. The encoded frame and all sockets are ready before the clock starts.
    const N = MAX_BATCH_EXTRAS;
    const R = USER_IDS_PER_SEC;
    const windowMs = ((3 * N - R) / R) * 1000; // ~573 ms
    const ids = Array.from({ length: N }, (_, i) => makeNodeId(77, 1 + i)); // missing nodes: cost is the scan
    const frames = new Map<number, Uint8Array>();
    const frame = (room: number) => {
      let f = frames.get(room);
      if (!f) frames.set(room, (f = encodeMsg({ tag: MsgTag.OPS, room, clientSeq: 1, ops: [{ k: OpKind.DELETE, ids }] })));
      return f;
    };
    /** One N-id batch: 'ack', 'user_rate_limited' (the per-user bucket) or another error code. */
    const batch = async (c: Client, room: number) => {
      c.ws.send(frame(room));
      const m = await c.next((x) => (x.kind === 'bin' && x.msg.tag === MsgTag.ACK) || (x.kind === 'text' && x.msg.type === 'error'), 20_000);
      if (m.kind === 'bin') return 'ack';
      return m.msg.code === 'rate_limited' && m.msg.message === 'user op rate exceeded' ? 'user_rate_limited' : `${m.msg.code}: ${m.msg.message}`;
    };
    const tries: string[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      const t = await seedTenant(h.db, 'editor');
      const base = metric(h, 'linora_rt_connections');
      // one batch per socket: a 1 MiB frame drains a socket's own byte bucket
      const socks: { c: Client; room: number }[] = [];
      for (let i = 0; i < 4; i++) {
        const c = await connect(h, t);
        socks.push({ c, room: (await c.subscribe(t.pageId)).room });
        frame(socks[i].room);
      }
      const t0 = performance.now();
      const outcome = [await batch(socks[0].c, socks[0].room)];
      const acked1 = performance.now();
      outcome.push(await batch(socks[1].c, socks[1].room));
      // the third batch finds the bucket back at >= 0 once (2N - R) / R s (~49 ms) passed since the first was charged
      await sleep(Math.max(0, acked1 + ((2 * N - R) / R) * 1000 + 5 - performance.now()));
      outcome.push(await batch(socks[2].c, socks[2].room));
      outcome.push(await batch(socks[3].c, socks[3].room));
      const depletedMs = performance.now() - t0;
      await Promise.all(socks.map((s) => s.c.close()));
      // every socket of the user is gone (its bucket is remembered, SR-10); a new one must not start with a full bucket
      while (metric(h, 'linora_rt_connections') > base) await sleep(1);
      const c = await connect(h, t);
      const after = await batch(c, (await c.subscribe(t.pageId)).room);
      const totalMs = performance.now() - t0;
      await c.close();
      tries.push(`${outcome} in ${depletedMs.toFixed(0)} ms, ${after} after the reconnect at ${totalMs.toFixed(0)} ms`);
      if (depletedMs < windowMs) assert.deepEqual(outcome, ['ack', 'ack', 'ack', 'user_rate_limited'], `per-user id budget (USER_IDS_PER_SEC), got ${outcome}`);
      if (totalMs < windowMs) {
        assert.equal(after, 'user_rate_limited', 'the depleted bucket survived the reconnect');
        ctx.diagnostic(tries.join('; '));
        return;
      }
      await sleep(1000); // too slow to prove anything; let the remembered bucket refill before the next user
    }
    assert.fail(`no attempt finished within ${windowMs.toFixed(0)} ms of its first batch (machine too slow to prove SR-10): ${tries.join('; ')}`);
  });

  test('SR-16: a structure section that inflates past the cap fails the index load (busy), it does not exhaust memory', { timeout: 30_000 }, async () => {
    const t = await seedTenant(h.db, 'editor');
    const dir = join(h.cfg.server.blobDir, 'pages', t.pageId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '1.struct.gz'), gzipSync(Buffer.alloc(4 << 20))); // 4 MiB of zeros, cap 1 MiB
    await h.db.sql`
      insert into page_snapshots (page_id, seq, format, codec, rules_version, node_count, raw_bytes, stored_bytes, struct_bytes, blob_key, content_hash)
      values (${t.pageId}, 0, 1, 1, 1, 1, 1, 1, 1, ${`pages/${t.pageId}/1.snap.gz`}, ${Buffer.alloc(32)})`;
    const c = await connect(h, t);
    const { room } = await c.subscribe(t.pageId);
    c.sendOps(room, 1, [{ k: OpKind.CREATE, id: makeNodeId(c.clientId, 1), kind: NodeKind.RECT, parent: ROOT_ID, key: key(1), props: [] }]);
    const e = await c.text('error', 10_000);
    assert.equal(e.code, 'busy');
    assert.match(e.message, /structural index unavailable/);
    await c.close();
  });
});
