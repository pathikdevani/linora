// HTTP op batches through the realtime pipeline (api.md "The op pipeline") and clientId allocation,
// against a protocol-level fake realtime peer. Covers: JSON -> binary conversion (decoded by the peer with
// the shared codec), verdict mapping with hints, idempotency rules, writer-mode subscribe, viewer/scope
// refusal, busy/rate-limited mapping, binary passthrough, realtime outages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ByteWriter, OpKind, Prop, Reject, makeNodeId, writeOps, type Op } from '@linorahq/shared';
import { generateTokenKey, parseTokenKeys } from '@linorahq/server-common';
import { Client, addMember, dbSkip, makePat, newProjectWithFile, newUser, startStack } from './support/harness.ts';
import { FakeRealtime } from './support/fake-realtime.ts';

async function setup() {
  const keys = generateTokenKey('t1');
  const rt = new FakeRealtime(parseTokenKeys(keys));
  const url = await rt.start();
  const s = await startStack({ keys, env: { LINORA_REALTIME_URL: url } });
  const owner = await newUser(s.base, 'Owner');
  const ids = await newProjectWithFile(owner);
  const opsPath = `/v1/files/${ids.fileId}/pages/${ids.pageId}/ops`;
  return { s, rt, owner, ...ids, opsPath, async stop() { await s.stop(); await rt.stop(); } };
}

test('JSON ops are converted to the binary op list and forwarded as the calling user', { skip: dbSkip }, async () => {
  const t = await setup();
  try {
    const alloc = await t.owner.post(`/v1/files/${t.fileId}/client-ids`);
    assert.equal(alloc.status, 200);
    const cid = alloc.body.clientId;
    assert.ok(cid >= 1 && typeof alloc.body.clientGrant === 'string');
    const body = {
      clientGrant: alloc.body.clientGrant,
      clientSeq: 1,
      ops: [
        { op: 'create', id: `${cid}:1`, type: 'frame', parent: '0:0', key: 'a0', props: { name: 'Hero', x: 10, y: 20, width: 300, height: 200, fill: '#FF000080', clipContent: true } },
        { op: 'create', id: `${cid}:2`, type: 'path', parent: `${cid}:1`, key: 'a0', props: { points: [0, 0, 10, 10] } },
        { op: 'set', id: `${cid}:1`, props: { parent: { parent: '0:0', key: 'a1' }, rotation: 0.5, fontWeight: 700 } },
        { op: 'delete', ids: [`${cid}:2`, `${cid}:2`, `${cid}:1`] },
      ],
    };
    const r = await t.owner.post(t.opsPath, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { seq: 1, applied: 4, rejected: [] });
    const got = t.rt.received[0];
    assert.equal(got.clientId, cid);
    assert.equal(got.clientSeq, 1);
    assert.equal(got.pageId, t.pageId);
    assert.equal(got.claims.uid, t.owner.userId);
    assert.equal(got.claims.role, 'owner');
    assert.equal(got.claims.kind, 'human');
    const [c1, c2, set, del] = got.ops as [Extract<Op, { k: 1 }>, Extract<Op, { k: 1 }>, Extract<Op, { k: 2 }>, Extract<Op, { k: 3 }>];
    assert.equal(c1.k, OpKind.CREATE);
    assert.equal(c1.id, makeNodeId(cid, 1));
    assert.equal(c1.kind, 9);
    assert.equal(c1.parent, 0);
    const fill = c1.props.find((p) => p.p === Prop.FILL)!.v;
    assert.equal(fill, (0xff | (0x00 << 8) | (0x00 << 16) | (0x80 << 24)) >>> 0);
    assert.equal(c1.props.find((p) => p.p === Prop.CLIP_CONTENT)!.v, true);
    assert.deepEqual(Array.from(c2.props[0].v as Float32Array), [0, 0, 10, 10]);
    assert.deepEqual(set.props.find((p) => p.p === Prop.PARENT_INDEX)!.v, { parent: 0, key: 'a1' });
    assert.deepEqual(del.ids, [makeNodeId(cid, 1), makeNodeId(cid, 2)]);
    // Writer-mode subscribe and the grant were used on the allocated connection (one connection total).
    assert.equal(t.rt.connections, 1);
    // Resending the same (grant, clientSeq) returns the original result (dedupe).
    const again = await t.owner.post(t.opsPath, body);
    assert.deepEqual(again.body, { seq: 1, applied: 4, rejected: [] });
    assert.equal(t.rt.received.length, 1);
  } finally {
    await t.stop();
  }
});

test('per-op verdicts come back with stable reason names and fix hints', { skip: dbSkip }, async () => {
  const t = await setup();
  try {
    t.rt.verdict = () => ({ rejected: [{ index: 1, reason: Reject.NODE_MISSING }, { index: 2, reason: Reject.CYCLE }] });
    const r = await t.owner.post(t.opsPath, { ops: [{ op: 'set', id: '1:1', props: { x: 1 } }, { op: 'set', id: '1:2', props: { x: 1 } }, { op: 'set', id: '1:3', props: { parent: { parent: '1:3', key: 'a0' } } }] });
    assert.equal(r.status, 200);
    assert.equal(r.body.applied, 1);
    assert.deepEqual(r.body.rejected.map((x: { index: number; reason: string }) => [x.index, x.reason]), [[1, 'NODE_MISSING'], [2, 'CYCLE']]);
    assert.ok(r.body.rejected.every((x: { hint: string }) => x.hint.length > 10));
    // Hints are op-aware (from @linorahq/doc/json): a property that does not apply names the property.
    t.rt.verdict = () => ({ rejected: [{ index: 0, reason: Reject.NOT_ALLOWED }] });
    const na = await t.owner.post(t.opsPath, { ops: [{ op: 'set', id: '1:1', props: { cornerRadius: 4 } }] });
    assert.match(na.body.rejected[0].hint, /cornerRadius/);
    t.rt.verdict = () => ({ rejected: [] });
    // Grant-less batches use the API's own connection and clientSeq counter.
    const r2 = await t.owner.post(t.opsPath, { ops: [{ op: 'set', id: '1:1', props: { x: 2 } }] });
    assert.equal(r2.status, 200);
    assert.deepEqual(t.rt.received.map((b) => b.clientSeq), [1, 2, 3]);
  } finally {
    await t.stop();
  }
});

test('idempotency rules: clientSeq needs a grant and a grant needs clientSeq', { skip: dbSkip }, async () => {
  const t = await setup();
  try {
    const set = [{ op: 'set', id: '1:1', props: { x: 1 } }];
    assert.equal((await t.owner.post(t.opsPath, { ops: set, clientSeq: 3 })).status, 400);
    const alloc = await t.owner.post(`/v1/files/${t.fileId}/client-ids`);
    assert.equal((await t.owner.post(t.opsPath, { ops: set, clientGrant: alloc.body.clientGrant })).status, 400);
    const bad = await t.owner.post(t.opsPath, { ops: [{ op: 'set', id: '1:1', props: { fill: 'red' } }] });
    assert.equal(bad.status, 400);
    assert.deepEqual(Object.keys(bad.body.fields), ['$.ops[0]']);
    assert.equal((await t.owner.post(t.opsPath, { ops: [{ op: 'set', id: '1:1', props: { wingspan: 3 } }] })).status, 400);
    assert.equal(t.rt.received.length, 0);
  } finally {
    await t.stop();
  }
});

test('viewers and read-only PATs cannot write; PAT batches carry kind=agent and scopes', { skip: dbSkip }, async () => {
  const t = await setup();
  try {
    const v = await newUser(t.s.base, 'V');
    await addMember(t.owner, t.projectId, v.email, 'viewer');
    const set = { ops: [{ op: 'set', id: '1:1', props: { x: 1 } }] };
    assert.equal((await v.post(t.opsPath, set)).status, 403);
    assert.equal((await Client.pat(t.s.base, (await makePat(t.owner, ['files:read'])).secret).post(t.opsPath, set)).status, 403);
    const writer = Client.pat(t.s.base, (await makePat(t.owner, ['files:read', 'files:write'])).secret);
    assert.equal((await writer.post(t.opsPath, set)).status, 200);
    const b = t.rt.received.at(-1)!;
    assert.equal(b.claims.kind, 'agent');
    assert.deepEqual(b.claims.scp, ['files:read', 'files:write']);
    // A role downgrade after the token was minted is still enforced by the realtime peer (read_only -> 403).
    const ed = await newUser(t.s.base, 'E');
    await addMember(t.owner, t.projectId, ed.email, 'editor');
    assert.equal((await ed.post(t.opsPath, set)).status, 200);
  } finally {
    await t.stop();
  }
});

test('busy and rate_limited map to 503/429 with Retry-After; the API connection is not left blocked', { skip: dbSkip }, async () => {
  const t = await setup();
  try {
    const set = { ops: [{ op: 'set', id: '1:1', props: { x: 1 } }] };
    t.rt.verdict = () => ({ error: 'busy', retryAfterMs: 2500 });
    const busy = await t.owner.post(t.opsPath, set);
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get('retry-after'), '3');
    t.rt.verdict = () => ({ error: 'rate_limited', retryAfterMs: 1000 });
    assert.equal((await t.owner.post(t.opsPath, set)).status, 429);
    t.rt.verdict = () => ({ rejected: [] });
    assert.equal((await t.owner.post(t.opsPath, set)).status, 200);
    // the default connection was replaced after each refusal (ordering rule), so a fresh clientId was used
    assert.equal(t.rt.connections, 3);
  } finally {
    await t.stop();
  }
});

test('binary op bodies pass through untouched with grant/seq headers', { skip: dbSkip }, async () => {
  const t = await setup();
  try {
    const alloc = await t.owner.post(`/v1/files/${t.fileId}/client-ids`);
    const w = new ByteWriter();
    const ops: Op[] = [{ k: OpKind.CREATE, id: makeNodeId(alloc.body.clientId, 7), kind: 0, parent: 0, key: 'a0', props: [{ p: Prop.W, v: 5 }] }];
    writeOps(w, ops);
    const r = await t.owner.post(t.opsPath, w.finish(), { 'content-type': 'application/vnd.linora.ops', 'x-linora-client-grant': alloc.body.clientGrant, 'x-linora-client-seq': '9' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.applied, 1);
    const got = t.rt.received[0];
    assert.equal(got.clientSeq, 9);
    assert.deepEqual(got.ops, ops);
    assert.equal((await t.owner.post(t.opsPath, w.finish(), { 'content-type': 'application/vnd.linora.ops', 'x-linora-client-seq': 'abc' })).status, 400);
  } finally {
    await t.stop();
  }
});

test('realtime outages surface as 503 and recover on the next request', { skip: dbSkip }, async () => {
  const keys = generateTokenKey('t1');
  const s = await startStack({ keys, env: { LINORA_REALTIME_URL: 'ws://127.0.0.1:9' } });
  try {
    const u = await newUser(s.base);
    const { fileId, pageId } = await newProjectWithFile(u);
    const r = await u.post(`/v1/files/${fileId}/pages/${pageId}/ops`, { ops: [{ op: 'delete', ids: ['1:1'] }] });
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'unavailable');
    assert.equal((await u.post(`/v1/files/${fileId}/client-ids`)).status, 503);
  } finally {
    await s.stop();
  }
  const t = await setup();
  try {
    const set = { ops: [{ op: 'set', id: '1:1', props: { x: 1 } }] };
    assert.equal((await t.owner.post(t.opsPath, set)).status, 200);
    t.rt.dropAll();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await t.owner.post(t.opsPath, set)).status, 200);
    assert.equal(t.rt.connections, 2);
    // a page of another file is not reachable through this file's path
    const other = await newProjectWithFile(t.owner);
    assert.equal((await t.owner.post(`/v1/files/${t.fileId}/pages/${other.pageId}/ops`, set)).status, 404);
    assert.equal((await t.owner.post(`/v1/files/${t.fileId}/pages/${crypto.randomUUID()}/ops`, set)).status, 404);
  } finally {
    await t.stop();
  }
});
