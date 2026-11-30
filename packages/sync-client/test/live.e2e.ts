// Live end-to-end check against a running local stack (not part of `npm test`):
//   npm run db:up && npm run db:migrate && npm run dev:api & npm run dev:realtime &
//   node packages/sync-client/test/live.e2e.ts [http://localhost:8787]
// Signs up a user, creates a PAT, a project and a file, opens the first page from two RemoteSyncClients
// (real API snapshot + real realtime tier), edits concurrently (including a delete/edit conflict and an
// undo), and checks that both replicas end byte-identical, presence arrives, and verdicts match.

import assert from 'node:assert/strict';
import { Prop, ROOT_ID, OpKind, NodeKind, apiPath, type ApiRoute } from '@linorahq/shared';
import { docFactory, keyBetween } from '@linorahq/doc';
import { createSyncClient } from '../src/client.ts';
import type { ReplicaSession } from '../src/session.ts';

const base = process.argv[2] ?? 'http://localhost:8787';
const stamp = Date.now();

async function call(route: ApiRoute, params: Record<string, string>, body: unknown, auth: { cookie?: string; csrf?: string; pat?: string }): Promise<{ data: any; res: Response }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Origin: base };
  if (auth.cookie) headers.Cookie = auth.cookie;
  if (auth.csrf) headers['X-CSRF-Token'] = auth.csrf;
  if (auth.pat) headers.Authorization = `Bearer ${auth.pat}`;
  const { API } = await import('@linorahq/shared');
  const res = await fetch(base + apiPath(route, params), { method: API[route].method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${route} ${res.status}: ${text}`);
  return { data: text ? JSON.parse(text) : null, res };
}

const signup = await call('signup', {}, { email: `live-${stamp}@example.com`, password: 'correct horse battery', name: 'Live Test' }, {});
const cookie = (signup.res.headers.get('set-cookie') ?? '').split(/,(?=\s*\w+=)/).map((c) => c.split(';')[0]).join('; ');
const csrf = signup.res.headers.get('x-csrf-token') ?? '';
const { data: tok } = await call('createToken', {}, { name: 'live e2e', scopes: ['files:read', 'files:write', 'projects:admin'] }, { cookie, csrf });
const pat: string = tok.secret;
const { data: project } = await call('createProject', {}, { name: 'Live e2e' }, { pat });
const { data: file } = await call('createFile', { projectId: project.id }, { name: 'Live file' }, { pat });
const fileId: string = file.file.id;
const pageId: string = file.pages[0].id;

const mk = (name: string) =>
  createSyncClient({
    baseUrl: base,
    fileId,
    getRealtimeToken: async () => (await call('realtimeToken', {}, { fileId }, { pat })).data,
    client: { name, kind: 'human', version: '0' },
    docs: docFactory,
    headers: () => ({ Authorization: `Bearer ${pat}` }),
  });

const waitFor = async (cond: () => boolean, what: string, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

const ca = mk('A');
const cb = mk('B');
const a: ReplicaSession = await ca.openPage(pageId);
const b: ReplicaSession = await cb.openPage(pageId);
await waitFor(() => a.state === 'live' && b.state === 'live', 'both live');

// concurrent creates and edits
const f = a.newId();
a.commit([{ k: OpKind.CREATE, id: f, kind: NodeKind.FRAME, parent: ROOT_ID, key: keyBetween(null, null), props: [{ p: Prop.W, v: 400 }, { p: Prop.H, v: 300 }] }]);
const r1 = a.newId();
a.commit([{ k: OpKind.CREATE, id: r1, kind: NodeKind.RECT, parent: f, key: 'a0', props: [{ p: Prop.X, v: 10 }] }]);
await waitFor(() => b.doc.has(r1), 'B sees A\'s rect');
// conflict: B edits r1 while A deletes it, then A undoes the delete
b.commit([{ k: OpKind.SET, id: r1, props: [{ p: Prop.FILL, v: 0xff0000ff }] }]);
a.commit([{ k: OpKind.DELETE, ids: [r1] }], { label: 'Delete' });
a.undo();
for (let i = 0; i < 20; i++) b.commit([{ k: OpKind.CREATE, id: b.newId(), kind: NodeKind.ELLIPSE, parent: f, key: 'a1', props: [{ p: Prop.X, v: i * 5 }] }]);
a.setPresence({ cursor: { x: 12, y: 34 } });
await waitFor(() => b.peers().get(a.clientId)?.cursor?.x === 12, 'presence A -> B');
await Promise.all([a.flush(), b.flush()]);
await waitFor(() => a.doc.seq === b.doc.seq, 'same seq');
const sa = a.doc.encodeSnapshot();
const sb = b.doc.encodeSnapshot();
assert.ok(sa.length === sb.length && sa.every((x, i) => x === sb[i]), 'replicas differ');
assert.equal(a.stats.mismatches + b.stats.mismatches, 0);
assert.equal(a.stats.unexpectedRejections + b.stats.unexpectedRejections, 0);
// a third client loading the snapshot + tail sees the same state
const cc = mk('C');
const c = await cc.openPage(pageId);
await waitFor(() => c.state === 'live', 'C live');
const sc = c.doc.encodeSnapshot();
assert.ok(sc.length === sa.length && sc.every((x, i) => x === sa[i]), 'late joiner differs');
console.log(`live e2e ok: seq ${a.doc.seq}, ${a.doc.nodeCount} nodes, clients ${a.clientId}/${b.clientId}/${c.clientId}, rtt ${ca.connection.rtt.toFixed(1)} ms`);
for (const x of [ca, cb, cc]) x.close();
