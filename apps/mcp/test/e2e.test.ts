// End to end against a real local stack (apps/realtime, apps/api, apps/docworker as child processes on a
// per-run database). Covers the WP-F acceptance: handshake on stdio and Streamable HTTP with every tool
// listed; a 1,000-node tree in one call under 1 s that a second (human) peer receives live; the agent's
// cursor visible to that peer; undo isolation; viewer PATs get read_only; text boxes agree with the
// doc worker; every network call goes to /v1 or the realtime endpoint. Also the hosted-transport limits from
// the 2026-11 security review (id budget, body caps, session caps, call gates, forwarded address).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MCP_TOOLS, OpKind, formatNodeId, type Op, type PeerState } from '@linorahq/shared';
import { decodeBlock } from '@linorahq/doc/inverse';
import { createTextMeasurer } from '@linorahq/doc/text';
import { AgentSession } from '../src/session.ts';
import { callTool } from '../src/server.ts';
import { startHttpHost } from '../src/http.ts';
import { RealtimeConnection, type RoomChannel } from '@linorahq/sync-client/connection';
import { addMember, asPerson, makePat, projectWithFile, signup, stackSkip, startStack, type Person, type Stack } from './support/stack.ts';
import { cardTree } from './support/trees.ts';

const MAIN = resolve(import.meta.dirname, '../src/main.ts');
v8.setFlagsFromString('--expose_gc');
const gc = vm.runInNewContext('gc') as () => void;
const skip = await stackSkip();

let st: Stack;
let ada: Person;
let pat: string;
let file: { projectId: string; fileId: string; pageId: string };

before(async () => {
  if (skip) return;
  st = await startStack();
  ada = await signup(st.api, 'Ada');
  pat = await makePat(st.api, ada);
  file = await projectWithFile(st.api, ada, 'E2E');
});
after(async () => {
  await st?.stop();
});

const text = (r: object) => ((((r as { content?: unknown }).content ?? []) as { type: string; text?: string }[]).find((c) => c.type === 'text')?.text ?? '');
const structured = <T = Record<string, unknown>>(r: { structuredContent?: unknown }) => r.structuredContent as T;

async function call(s: AgentSession, name: string, args: Record<string, unknown>) {
  const r = await callTool(s, name, args, true);
  if (r.isError) throw new Error(`${name}: ${text(r)}`);
  return r;
}

/** A person in the web app: realtime peer (kind human) minted from the browser session. */
async function humanPeer(p: Person, fileId: string, pageId: string): Promise<{ conn: RealtimeConnection; room: RoomChannel; broadcasts: { seq: number; client: number; ops: Op[] }[] }> {
  const conn = new RealtimeConnection({
    fileId,
    client: { name: 'web', kind: 'human', version: 'test' },
    getRealtimeToken: () => asPerson(st.api, p, 'POST', '/v1/realtime/token', { fileId }),
  });
  await conn.connect();
  const broadcasts: { seq: number; client: number; ops: Op[] }[] = [];
  const room = await conn.openRoom(pageId, { sinceSeq: 0, events: { broadcast: (seq, client, ops) => broadcasts.push({ seq, client, ops }) } });
  return { conn, room, broadcasts };
}

async function until(pred: () => boolean, ms = 5000, what = 'condition') {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('stdio: handshake, every MCP_TOOLS entry listed, instructions, a tool call and a 1,000-node create', { skip }, async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [MAIN], env: { ...process.env, LINORA_URL: st.api, LINORA_TOKEN: pat, LINORA_MCP_TRANSPORT: 'stdio' } as Record<string, string>, stderr: 'pipe' });
  const client = new Client({ name: 'e2e', version: '1' });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), MCP_TOOLS.map((t) => t.name).sort());
    assert.match(client.getInstructions() ?? '', /client:counter/);
    const projects = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.ok(text(projects).includes(file.projectId.slice(0, 8)));
    assert.equal(projects.structuredContent, undefined, 'text only by default (saves agent context)');
    const opened = await client.callTool({ name: 'open_page', arguments: { fileId: file.fileId.slice(0, 8) } });
    assert.ok(!opened.isError, text(opened));
    const { nodes, count } = cardTree(1000, { y: -5000 });
    assert.equal(count, 1000);
    const t0 = performance.now();
    const created = await client.callTool({ name: 'create_nodes', arguments: { nodes } });
    const ms = performance.now() - t0;
    assert.ok(!created.isError, text(created));
    assert.match(text(created), /created 1000 \(1 top-level\)/);
    assert.ok(ms < 1000, `1,000-node tree over stdio took ${ms.toFixed(0)} ms`);
    const bad = await client.callTool({ name: 'create_nodes', arguments: { nodes: [{ type: 'circle' }] } });
    assert.equal(bad.isError, true);
    assert.match(text(bad), /nodes\[0\]\.type: "circle" is not one of .*Fix:/);
  } finally {
    await client.close();
  }
});

test('Streamable HTTP: PAT per request, session bound to its token, structuredContent opt-in', { skip }, async () => {
  const host = await startHttpHost({ apiUrl: st.api, host: '127.0.0.1', port: 0, structured: true });
  const url = new URL(`http://127.0.0.1:${host.port}/mcp`);
  try {
    const client = new Client({ name: 'e2e-http', version: '1' });
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${pat}` } } });
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, MCP_TOOLS.length);
    assert.ok(tools.find((t) => t.name === 'get_outline')?.annotations?.readOnlyHint);
    const r = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.ok(Array.isArray((r.structuredContent as { projects: unknown[] }).projects));
    assert.equal(host.sessions(), 1);

    // Another (valid) token may not ride on this session.
    const bob = await signup(st.api, 'Bob');
    const bobPat = await makePat(st.api, bob);
    const hijack = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${bobPat}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': transport.sessionId!, 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    });
    assert.equal(hijack.status, 403);
    // Bad tokens never get a session.
    const bad = new Client({ name: 'bad', version: '1' });
    await assert.rejects(bad.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer linora_pat_nope' } } })));
    const none = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(none.status, 401);
    await transport.terminateSession();
    await client.close();
    await until(() => host.sessions() === 0, 2000, 'session close');
  } finally {
    await host.close();
  }
});

test('ADR 0604: an unreachable token realtime url fails open_page fast; LINORA_MCP_REALTIME_URL joins anyway', { skip }, async () => {
  // The API advertises a browser-facing url this adapter cannot reach (like ws://127.0.0.1:8080 inside Docker).
  const browserOnly: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    if (!String(input).endsWith('/v1/realtime/token') || res.status !== 200) return res;
    const body = (await res.json()) as { url: string };
    return new Response(JSON.stringify({ ...body, url: body.url.replace(/^wss?:\/\/[^/]+/, 'ws://127.0.0.1:1') }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const f = await projectWithFile(st.api, ada, 'Realtime origin');
  const stuck = new AgentSession({ apiUrl: st.api, token: pat, fetch: browserOnly, joinTimeoutMs: 1500 });
  try {
    const t0 = Date.now();
    const r = await callTool(stuck, 'open_page', { fileId: f.fileId });
    assert.ok(r.isError, text(r));
    assert.match(text(r), /^unavailable: realtime: no connection to ws:\/\/127\.0\.0\.1:1\/v1\/realtime within 1\.5 s .*Fix: .*LINORA_MCP_REALTIME_URL/);
    assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`);
    assert.match(text(await callTool(stuck, 'get_outline', {})), /^no_page:/);
  } finally {
    stuck.close();
  }
  const routed = new AgentSession({ apiUrl: st.api, token: pat, fetch: browserOnly, realtimeUrl: st.realtime });
  try {
    await call(routed, 'open_page', { fileId: f.fileId });
    const made = structured<{ refs: Record<string, string> }>(await call(routed, 'create_nodes', { nodes: [{ type: 'rect', ref: 'r', x: 1, y: 2, width: 30, height: 40 }] }));
    const got = structured<{ rows: unknown[][] }>(await call(routed, 'get_nodes', { ids: [made.refs.r!], fields: ['id', 'bounds'] }));
    assert.deepEqual(got.rows[0], [made.refs.r, [1, 2, 30, 40]]);
  } finally {
    routed.close();
  }
});

test('live peer: 1,000-node tree in one call (< 1 s) reaches a browser peer; the agent cursor is visible', { skip }, async () => {
  const human = await humanPeer(ada, file.fileId, file.pageId);
  const s = new AgentSession({ apiUrl: st.api, token: pat });
  try {
    await call(s, 'open_page', { fileId: file.fileId });
    await until(() => [...human.room.peers().values()].some((p) => p.kind === 'agent'), 5000, 'agent peer');
    const agentId = s.page!.clientId;
    const { nodes } = cardTree(1000, { x: 5000, y: 0 });
    const t0 = performance.now();
    const r = await call(s, 'create_nodes', { nodes });
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `create_nodes 1,000 took ${ms.toFixed(0)} ms`);
    const out = structured<{ seq: number; refs: Record<string, string>; ids: string[]; rejected: unknown[] }>(r);
    assert.deepEqual(out.rejected, []);
    assert.ok(out.refs.board);
    // The browser peer receives every node in the broadcast for that seq.
    await until(() => human.broadcasts.some((b) => b.seq === out.seq), 5000, 'broadcast');
    const b = human.broadcasts.find((x) => x.seq === out.seq)!;
    assert.equal(b.client, agentId);
    const received = b.ops.reduce((n, op) => n + (op.k === OpKind.CREATE_BULK ? decodeBlock(op.block).nodes.length : 0), 0);
    assert.equal(received, 1000);
    // Presence: the agent's cursor sits on what it just made, its selection is the new frame.
    await until(() => {
      const p = [...human.room.peers().values()].find((x) => x.clientId === agentId) as PeerState | undefined;
      return !!p?.cursor && p.selection.mode === 'ids' && p.selection.ids.length === 1;
    }, 3000, 'agent cursor');
    const peer = human.room.peers().get(agentId)!;
    assert.equal(peer.kind, 'agent');
    assert.equal(formatNodeId((peer.selection as { ids: number[] }).ids[0]), out.refs.board);
    assert.ok(peer.cursor!.x > 5000 && peer.cursor!.x < 9000, `cursor ${JSON.stringify(peer.cursor)}`);
    // Reads after the edit see it (read-your-writes through the doc worker).
    const outline = await call(s, 'get_outline', { rootId: out.refs.board, depth: 1, maxNodes: 5 });
    assert.match(text(outline), new RegExp(`${out.refs.board} frame "board"`));
  } finally {
    s.close();
    human.conn.close();
  }
});

test('undo reverts only the agent\'s own edits and never overwrites a later human edit', { skip }, async () => {
  const f = await projectWithFile(st.api, ada, 'Undo');
  const human = await humanPeer(ada, f.fileId, f.pageId);
  const s = new AgentSession({ apiUrl: st.api, token: pat });
  try {
    await call(s, 'open_page', { fileId: f.fileId });
    const created = structured<{ refs: Record<string, string> }>(await call(s, 'create_nodes', { nodes: [{ type: 'rect', ref: 'a', x: 0, y: 0 }, { type: 'rect', ref: 'b', x: 200, y: 0 }] }));
    const { a, b } = created.refs;
    await call(s, 'update_nodes', { updates: [{ id: a, fill: '#FF0000', opacity: 0.5 }, { id: b, fill: '#00FF00' }] });
    // The human edits after the agent: a's opacity (same prop the agent set), a's x, and creates their own node.
    const hId = human.conn.newId();
    const ack = await human.room.send([
      { k: OpKind.SET, id: Number(a.split(':')[0]) * 2 ** 29 + Number(a.split(':')[1]), props: [{ p: 16, v: 0.25 }, { p: 8, v: 77 }] },
      { k: OpKind.CREATE, id: hId, kind: 0, parent: 0, key: 'a5', props: [{ p: 10, v: 10 }, { p: 11, v: 10 }] },
    ]);
    assert.deepEqual(ack.rejected, []);
    const changes = text(await call(s, 'get_changes', { sinceSeq: 0 }));
    assert.match(changes, new RegExp(`created ${formatNodeId(hId)}`));
    assert.match(changes, new RegExp(`changed ${a}`));
    // Undo the update: fill reverts on both, a's opacity keeps the human's 0.25.
    // A lone opacity edit undoes cleanly despite 1/255 quantization.
    await call(s, 'update_nodes', { updates: [{ id: b, opacity: 0.3 }] });
    assert.match(text(await call(s, 'undo', {})), /undid "Update 1"$|undid "Update 1" ·/);
    const u1 = text(await call(s, 'undo', {}));
    assert.match(u1, /undid "Update 2" \(kept 1 value someone else changed since\)/);
    const rows = structured<{ columns: string[]; rows: unknown[][] }>(await call(s, 'get_nodes', { ids: [a, b, formatNodeId(hId)], fields: ['fill', 'opacity', 'x'] }));
    const col = (row: unknown[], name: string) => row[rows.columns.indexOf(name)];
    assert.equal(col(rows.rows[0], 'fill'), '#D9D9D9');
    assert.equal(Math.round(Number(col(rows.rows[0], 'opacity')) * 255), 64); // the human's 0.25 (1/255 steps)
    assert.equal(col(rows.rows[0], 'x'), 77);
    assert.equal(col(rows.rows[1], 'fill'), '#D9D9D9');
    // Undo the create: the agent's nodes go, the human's node stays.
    await call(s, 'undo', {});
    const after = structured<{ columns: string[]; rows: unknown[][] }>(await call(s, 'get_nodes', { ids: [a, b, formatNodeId(hId)], fields: ['type'] }));
    assert.deepEqual(after.rows.map((r) => r[1]), [null, null, 'rect']);
    // Redo brings them back with the same ids.
    await call(s, 'redo', {});
    const back = structured<{ rows: unknown[][] }>(await call(s, 'get_nodes', { ids: [a, b], fields: ['type'] }));
    assert.deepEqual(back.rows.map((r) => r[1]), ['rect', 'rect']);
    assert.match(text(await callTool(s, 'undo', { steps: 100 })), /undid/);
    assert.match(text(await callTool(s, 'undo', {})), /nothing to undo/);
  } finally {
    s.close();
    human.conn.close();
  }
});

test('viewers and read-only tokens get clear read_only errors; reads still work', { skip }, async () => {
  const f = await projectWithFile(st.api, ada, 'Viewer');
  const vic = await signup(st.api, 'Vic');
  await addMember(st.api, ada, f.projectId, vic.email, 'viewer');
  const viewer = new AgentSession({ apiUrl: st.api, token: await makePat(st.api, vic) });
  const readOnlyPat = new AgentSession({ apiUrl: st.api, token: await makePat(st.api, ada, ['files:read']) });
  try {
    for (const s of [viewer, readOnlyPat]) {
      const open = await callTool(s, 'open_page', { fileId: f.fileId });
      assert.ok(!open.isError, text(open));
      const r = await callTool(s, 'create_nodes', { nodes: [{ type: 'rect' }] });
      assert.equal(r.isError, true);
      assert.match(text(r), /^read_only: .*Fix: .*editor access/);
      assert.ok(!(await callTool(s, 'get_outline', {})).isError);
    }
    const nf = await callTool(viewer, 'create_page', { fileId: f.fileId, name: 'x' });
    assert.match(text(nf), /^read_only: /);
  } finally {
    viewer.close();
    readOnlyPat.close();
  }
});

test('agent text boxes agree with the shared metrics as stored and served by the doc worker', { skip }, async () => {
  const f = await projectWithFile(st.api, ada, 'Text');
  const s = new AgentSession({ apiUrl: st.api, token: pat });
  try {
    await call(s, 'open_page', { fileId: f.fileId });
    const specs = [
      { type: 'text', ref: 't1', text: 'Get started', fontSize: 20, fontWeight: 700 },
      { type: 'text', ref: 't2', text: 'Wrapped body copy that runs over a couple of lines.', width: 140, fontSize: 14, lineHeight: 20 },
    ];
    const { refs } = structured<{ refs: Record<string, string> }>(await call(s, 'create_nodes', { nodes: specs }));
    const res = structured<{ columns: string[]; rows: unknown[][] }>(await call(s, 'get_nodes', { ids: [refs.t1, refs.t2], fields: ['width', 'height', 'textSizing'] }));
    const m = createTextMeasurer();
    const e1 = m.measure('Get started', 20, 700, 0, null);
    const e2 = m.measure(specs[1].text, 14, 400, 20, 140);
    const w = res.columns.indexOf('width');
    const h = res.columns.indexOf('height');
    // Rows carry the shortest decimal that round-trips the stored f32.
    const f32 = (v: unknown) => Math.fround(Number(v));
    assert.equal(f32(res.rows[0][w]), Math.fround(e1.w));
    assert.equal(f32(res.rows[0][h]), Math.fround(e1.h));
    assert.equal(f32(res.rows[1][w]), 140);
    assert.equal(f32(res.rows[1][h]), Math.fround(e2.h));
    assert.equal(e2.lines > 1, true);
  } finally {
    s.close();
  }
});

test('no private paths: every request goes to the public /v1 API or the realtime endpoint', { skip }, async () => {
  const f = await projectWithFile(st.api, ada, 'Paths');
  const urls: string[] = [];
  const sockets: string[] = [];
  const recording: typeof fetch = (input, init) => {
    urls.push(String(input));
    return fetch(input, init);
  };
  const s = new AgentSession({
    apiUrl: st.api,
    token: pat,
    fetch: recording,
    connectionFactory: (o) => new RealtimeConnection({ ...o, socketFactory: (url, protocols) => (sockets.push(url), new WebSocket(url, protocols) as never) }),
  });
  try {
    for (const [name, args] of [
      ['list_projects', {}], ['list_files', { projectId: f.projectId }], ['list_pages', { fileId: f.fileId }], ['open_page', { fileId: f.fileId }],
      ['create_nodes', { nodes: [{ type: 'frame', ref: 'f', children: [{ type: 'rect', ref: 'r' }] }] }], ['update_nodes', { updates: [{ id: 'r', fill: '#123456' }] }],
      ['transform_nodes', { ids: ['f'], translate: { dx: 5, dy: 5 } }], ['arrange_nodes', { ids: ['r'], parentId: '0:0' }], ['duplicate_nodes', { ids: ['f'] }],
      ['find_nodes', { types: ['rect'] }], ['get_nodes', { ids: ['f'] }], ['get_changes', { sinceSeq: 0 }], ['render', { maxSize: 64 }], ['set_selection', { ids: ['f'] }],
      ['delete_nodes', { ids: ['f'] }], ['undo', {}], ['redo', {}], ['create_page', { fileId: f.fileId, name: 'Two' }],
    ] as [string, Record<string, unknown>][]) {
      const r = await callTool(s, name, args);
      assert.ok(!r.isError, `${name}: ${text(r)}`);
    }
    assert.ok(urls.length > 10);
    for (const u of urls) assert.ok(u.startsWith(`${st.api}/v1/`), `non-public URL ${u}`);
    assert.ok(sockets.length >= 1);
    for (const u of sockets) assert.ok(u.startsWith(`${st.realtime}/v1/realtime?file=`), `unexpected socket ${u}`);
  } finally {
    s.close();
  }
});

test('editor tool map: every editor capability works through the MCP tools (docs/architecture/editor.md)', { skip }, async () => {
  const f = await projectWithFile(st.api, ada, 'Tool map');
  const human = await humanPeer(ada, f.fileId, f.pageId);
  const s = new AgentSession({ apiUrl: st.api, token: pat });
  type Table = { columns: string[]; rows: unknown[][] };
  const rows = async (ids: string[], fields: string[], childDepth = 0) => {
    const t = structured<Table>(await call(s, 'get_nodes', { ids, fields, childDepth }));
    return t.rows.map((r) => Object.fromEntries(t.columns.map((c, i) => [c, r[i]])) as Record<string, any>);
  };
  const near = (a: number, b: number, eps = 0.05) => assert.ok(Math.abs(a - b) <= eps, `${a} !~ ${b}`);
  try {
    await call(s, 'open_page', { fileId: f.fileId });
    // Shape, pencil, text and frame tools -> create_nodes.
    const { refs } = structured<{ refs: Record<string, string> }>(await call(s, 'create_nodes', {
      nodes: [
        { type: 'rect', ref: 'rect', x: 0, y: 0, width: 100, height: 50 },
        { type: 'ellipse', ref: 'ellipse', x: 150, y: 0 },
        { type: 'polygon', ref: 'tri', x: 300, y: 0 },
        { type: 'star', ref: 'star', x: 450, y: 0 },
        { type: 'line', ref: 'line', x1: 0, y1: 200, x2: 100, y2: 200 },
        { type: 'arrow', ref: 'arrow', x1: 0, y1: 250, x2: 100, y2: 300 },
        { type: 'path', ref: 'pencil', x: 200, y: 200, points: [[0, 0], [20, 10], [40, 0]] },
        { type: 'text', ref: 'label', x: 300, y: 200, text: 'Label' },
        { type: 'frame', ref: 'screen', x: 1000, y: 0, width: 400, height: 300, rotation: 90, children: [{ type: 'rect', ref: 'inner', x: 10, y: 10, width: 20, height: 20 }] },
      ],
    }));
    const types = await rows(Object.values(refs), ['type']);
    assert.deepEqual(types.map((r) => r.type), ['rect', 'ellipse', 'polygon', 'star', 'line', 'arrow', 'path', 'text', 'frame', 'rect']);
    // Move drag / nudge -> transform_nodes translate; group move -> moveTo.
    await call(s, 'transform_nodes', { ids: ['rect'], translate: { dx: 10, dy: 0 } });
    await call(s, 'transform_nodes', { ids: ['rect', 'ellipse'], moveTo: { x: 500, y: 500 } });
    const moved = await rows([refs.rect, refs.ellipse], ['bounds']);
    near(Math.min(moved[0].bounds[0], moved[1].bounds[0]), 500);
    near(Math.min(moved[0].bounds[1], moved[1].bounds[1]), 500);
    // Resize handles (alt = from center) -> scale with anchor.
    const before = (await rows([refs.rect], ['bounds']))[0].bounds as number[];
    await call(s, 'transform_nodes', { ids: ['rect'], scale: { sx: 2, sy: 3, anchor: 'center' } });
    const scaled = (await rows([refs.rect], ['bounds', 'width', 'height']))[0];
    near(scaled.width, 200);
    near(scaled.height, 150);
    near(scaled.bounds[0] + scaled.bounds[2] / 2, before[0] + before[2] / 2);
    // Rotation (panel + transform), line endpoint drag (x1..y2).
    await call(s, 'transform_nodes', { ids: ['tri'], rotate: 30 });
    await call(s, 'update_nodes', { updates: [{ id: 'star', rotation: -45 }, { id: 'line', x2: 0, y2: 300 }] });
    const rot = await rows([refs.tri, refs.star, refs.line], ['rotation', 'width']);
    near(rot[0].rotation, (-30 * Math.PI) / 180, 1e-4);
    near(rot[1].rotation, (45 * Math.PI) / 180, 1e-4);
    near(rot[2].width, 100);
    near(rot[2].rotation, Math.PI / 2, 1e-4);
    // Properties: corner radius, opacity, stroke width, fill/stroke color.
    await call(s, 'update_nodes', { updates: [{ id: 'rect', cornerRadius: 8, opacity: 0.5, strokeWidth: 3, fill: '#112233', stroke: '#FF000080' }] });
    const props = (await rows([refs.rect], ['cornerRadius', 'strokeWidth', 'fill', 'stroke']))[0];
    assert.deepEqual([props.cornerRadius, props.strokeWidth, props.fill, props.stroke], [8, 3, '#112233', '#FF000080']);
    // Duplicate / alt-drag / copy-paste -> duplicate_nodes (also into another parent).
    const dup = structured<{ ids: string[] }>(await call(s, 'duplicate_nodes', { ids: ['rect'], dx: 0, dy: 300 }));
    const into = structured<{ ids: string[] }>(await call(s, 'duplicate_nodes', { ids: ['label'], parentId: 'screen', dx: 0, dy: 0 }));
    const dupRows = await rows([dup.ids[0], into.ids[0], refs.label], ['parent', 'bounds']);
    assert.equal(dupRows[0].parent, '0:0');
    assert.equal(dupRows[1].parent, refs.screen);
    near(dupRows[1].bounds[0], dupRows[2].bounds[0]); // same page position inside the rotated frame
    near(dupRows[1].bounds[1], dupRows[2].bounds[1]);
    // Bring forward / backward / front / back -> arrange_nodes order.
    const order = async () => (await rows(['0:0'], ['id'], 1)).slice(1).map((r) => r.id as string);
    await call(s, 'arrange_nodes', { ids: ['rect'], order: 'front' });
    assert.equal((await order()).at(-1), refs.rect);
    await call(s, 'arrange_nodes', { ids: ['rect'], order: 'back' });
    assert.equal((await order())[0], refs.rect);
    await call(s, 'arrange_nodes', { ids: ['rect'], order: 'forward' });
    assert.equal((await order())[1], refs.rect);
    await call(s, 'arrange_nodes', { ids: ['rect'], order: 'backward' });
    assert.equal((await order())[0], refs.rect);
    // Reparent (layers drag) keeps the page position, also into a rotated frame.
    const pageBox = (await rows([refs.star], ['bounds']))[0].bounds as number[];
    await call(s, 'arrange_nodes', { ids: ['star'], parentId: 'screen' });
    const re = (await rows([refs.star], ['parent', 'bounds']))[0];
    assert.equal(re.parent, refs.screen);
    for (let i = 0; i < 4; i++) near(re.bounds[i], pageBox[i], 0.1);
    // Marquee / select -> find_nodes region + set_selection (the browser peer sees it).
    const found = structured<{ rows: unknown[][] }>(await call(s, 'find_nodes', { region: { x: 490, y: 490, w: 400, h: 400 }, types: ['ellipse'] }));
    assert.equal(found.rows.length, 1);
    await call(s, 'set_selection', { ids: ['ellipse'] });
    const agentId = s.page!.clientId;
    await until(() => {
      const p = human.room.peers().get(agentId);
      return !!p && p.selection.mode === 'ids' && p.selection.ids.length === 1 && formatNodeId(p.selection.ids[0]) === refs.ellipse;
    }, 3000, 'selection presence');
    // Zoom / fit / pan -> render (region) and peers' viewports.
    human.room.setPresence({ viewport: { x: 0, y: 0, w: 1280, h: 800 }, cursor: { x: 10, y: 20 } });
    await until(() => s.page!.peers().some((p) => p.viewport !== null), 3000, 'human viewport');
    assert.match(text(await call(s, 'get_peers', {})), /"Ada" human · cursor 10,20 · viewport 0,0,1280,800/);
    const png = await call(s, 'render', { region: { x: 0, y: 0, w: 600, h: 400 }, maxSize: 128 });
    const img = (png.content as { type: string; mimeType?: string }[]).find((c) => c.type === 'image');
    assert.equal(img?.mimeType, 'image/png');
    // Delete / cut, and clear canvas (delete the root's children), then undo restores them.
    const kids = await order();
    assert.match(text(await callTool(s, 'delete_nodes', { ids: ['0:0'] })), /page root/);
    await call(s, 'delete_nodes', { ids: kids });
    assert.deepEqual(await order(), []);
    await call(s, 'undo', {});
    assert.deepEqual((await order()).sort(), [...kids].sort());
  } finally {
    s.close();
    human.conn.close();
  }
});

// ---------------------------------------------------------------- hosted transport limits (security review 2026-11)

const ACCEPT = 'application/json, text/event-stream';
const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } });

/** Raw initialize (+ initialized notification): status and session id. */
async function rawInit(url: URL, token: string, headers: Record<string, string> = {}): Promise<{ status: number; sid: string | null; body: string }> {
  const r = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: ACCEPT, ...headers }, body: INIT });
  const body = await r.text();
  const sid = r.headers.get('mcp-session-id');
  if (sid) await rawPost(url, token, sid, { jsonrpc: '2.0', method: 'notifications/initialized' });
  return { status: r.status, sid, body };
}

/** Raw POST on a session; JSON-RPC responses parsed from the SSE stream. */
async function rawPost(url: URL, token: string, sid: string, msg: unknown): Promise<{ status: number; messages: any[] }> {
  const r = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: ACCEPT, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-06-18' }, body: JSON.stringify(msg) });
  const t = await r.text();
  const messages = t.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  if (!messages.length && t.startsWith('{')) messages.push(JSON.parse(t));
  return { status: r.status, messages };
}

const callMsg = (id: number, name: string, args: Record<string, unknown>) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('SR-02 over HTTP: the 40-run probe gets a clean error and the host heap stays flat; normal calls still work', { skip }, async () => {
  const host = await startHttpHost({ apiUrl: st.api, host: '127.0.0.1', port: 0, structured: false });
  const client = new Client({ name: 'probe', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${host.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${pat}` } } }));
    const f = await projectWithFile(st.api, ada, 'Probe');
    assert.ok(!(await client.callTool({ name: 'open_page', arguments: { fileId: f.fileId } })).isError);
    const probe = Array.from({ length: 40 }, (_, i) => `${i + 1}:0-100000`);
    gc();
    const heap0 = process.memoryUsage().heapUsed;
    for (const name of ['delete_nodes', 'get_nodes', 'duplicate_nodes']) {
      const r = await client.callTool({ name, arguments: { ids: probe } });
      assert.equal(r.isError, true);
      assert.match(text(r), /^bad_args: ids: at most 10,000 ids per call \(ids\[0\] "1:0-100000" is 100,001 ids/);
    }
    const grew = process.memoryUsage().heapUsed - heap0;
    assert.ok(grew < 32 * 2 ** 20, `heap grew ${(grew / 2 ** 20).toFixed(1)} MiB (before the fix: ~300 MiB per call)`);
    // The largest legitimate create_nodes the repo exercises (10,000 nodes, 923 KB of JSON) fits the 1 MiB body cap.
    const { nodes, count } = cardTree(10_000, { y: -30_000 });
    assert.ok(JSON.stringify(nodes).length < 1024 * 1024 - 1024);
    const created = await client.callTool({ name: 'create_nodes', arguments: { nodes, returnIds: 'none' } });
    assert.ok(!created.isError, text(created));
    assert.match(text(created), new RegExp(`created ${count} `));
    const outline = await client.callTool({ name: 'get_outline', arguments: { depth: 1 } });
    assert.ok(!outline.isError, text(outline));
  } finally {
    await client.close();
    await host.close();
  }
});

test('SR-06: bodies are read only after authentication, capped while streaming, and share a byte budget', { skip }, async () => {
  const host = await startHttpHost({ apiUrl: st.api, host: '127.0.0.1', port: 0, structured: false });
  const url = new URL(`http://127.0.0.1:${host.port}/mcp`);
  try {
    const { sid } = await rawInit(url, pat);
    assert.ok(sid);
    const h = { authorization: `Bearer ${pat}`, 'content-type': 'application/json', accept: ACCEPT, 'mcp-session-id': sid!, 'mcp-protocol-version': '2025-06-18' };
    // Declared too big: refused before a byte is read.
    let r = await fetch(url, { method: 'POST', headers: h, body: 'x'.repeat(1024 * 1024 + 1) });
    assert.equal(r.status, 413);
    assert.match(await r.text(), /request body over 1048576 bytes; split the call/);
    // Streamed without a length: cut off at the cap, never buffered whole.
    let sent = 0;
    const total = 32 * 1024 * 1024;
    const stream = new ReadableStream({ pull(c) { if (sent >= total) return c.close(); sent += 65536; c.enqueue(new Uint8Array(65536)); } });
    r = await fetch(url, { method: 'POST', headers: h, body: stream, duplex: 'half' } as RequestInit);
    assert.equal(r.status, 413);
    await r.text();
    // At most the cap is read and 8 MiB more discarded (never buffered), then the connection is cut.
    assert.ok(sent < total, `the upload was cut off (sent ${sent} of ${total})`);
    assert.equal(host.bodyBytesInFlight(), 0);
    // Before a session exists (initialize) the cap is 64 KiB.
    r = await fetch(url, { method: 'POST', headers: { ...h, 'mcp-session-id': '' }, body: INIT.replace('"raw"', JSON.stringify('x'.repeat(70_000))) });
    assert.equal(r.status, 413);
    await r.text();
    // Unauthenticated requests are answered without buffering their body (the rest is discarded, so the client
    // reads the answer, not a reset): a malformed token, an unknown session, another token on this session.
    const big = 'x'.repeat(4 * 1024 * 1024);
    for (const [headers, status] of [
      [{ ...h, authorization: 'Bearer junk' }, 401],
      [{ ...h, 'mcp-session-id': 'nope' }, 404],
      [{ ...h, authorization: `Bearer linora_pat_${'A'.repeat(43)}` }, 403],
    ] as [Record<string, string>, number][]) {
      r = await fetch(url, { method: 'POST', headers, body: big });
      assert.equal(r.status, status);
      await r.text();
    }
    assert.equal(host.bodyBytesInFlight(), 0);
  } finally {
    await host.close();
  }
});

test('SR-06: sessions capped per token and per user (idle ones evicted), /v1/me cached, initialize rate-limited per address, agent address forwarded', { skip }, async () => {
  const seen: { url: string; xff: string | null }[] = [];
  const recording: typeof fetch = (input, init) => {
    seen.push({ url: String(input), xff: new Headers(init?.headers).get('x-forwarded-for') });
    return fetch(input, init);
  };
  const host = await startHttpHost({ apiUrl: st.api, host: '127.0.0.1', port: 0, structured: true, fetch: recording, maxSessionsPerToken: 2, maxSessionsPerUser: 3 });
  const url = new URL(`http://127.0.0.1:${host.port}/mcp`);
  try {
    const cara = await signup(st.api, 'Cara');
    const [a, b] = [await makePat(st.api, cara), await makePat(st.api, cara)];
    const meCalls = () => seen.filter((x) => x.url.endsWith('/v1/me')).length;
    const s1 = await rawInit(url, a, { 'x-forwarded-for': '203.0.113.9' });
    const s2 = await rawInit(url, a);
    assert.deepEqual([s1.status, s2.status], [200, 200]);
    assert.equal(meCalls(), 1, '/v1/me is cached per token');
    // The API sees the agent's address chain, not just this host.
    assert.match(seen.find((x) => x.url.endsWith('/v1/me'))!.xff ?? '', /^203\.0\.113\.9, (::ffff:)?127\.0\.0\.1$/);
    // Token cap 2: a third session evicts the least recently used idle one.
    const s3 = await rawInit(url, a);
    assert.equal(s3.status, 200);
    assert.equal((await rawPost(url, a, s1.sid!, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).status, 404);
    assert.equal((await rawPost(url, a, s2.sid!, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).status, 200);
    // User cap 3 covers all of the user's tokens.
    const s4 = await rawInit(url, b);
    const s5 = await rawInit(url, b);
    assert.deepEqual([s4.status, s5.status], [200, 200]);
    assert.equal(host.sessions(), 3);
    // s2 was used after s3 was opened, so s3 was the user's least recently used session.
    assert.equal((await rawPost(url, a, s3.sid!, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).status, 404, 'the user\'s LRU session went');
    assert.equal((await rawPost(url, a, s2.sid!, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).status, 200);
    // Well-formed junk tokens: one API check per token, then the cached answer.
    const before = meCalls();
    const junk = `linora_pat_${'Z'.repeat(43)}`;
    assert.equal((await rawInit(url, junk)).status, 401);
    assert.equal((await rawInit(url, junk)).status, 401);
    assert.equal(meCalls(), before + 1);
    // SR-20 (structured): document-content fields are labelled.
    const pr = await rawPost(url, b, s4.sid!, callMsg(3, 'list_projects', {}));
    assert.deepEqual(pr.messages[0].result.structuredContent.untrusted, ['projects[].name']);
  } finally {
    await host.close();
  }
  // Initialize is rate-limited per client address.
  const limited = await startHttpHost({ apiUrl: st.api, host: '127.0.0.1', port: 0, structured: false, initPerIpBurst: 2, initPerIpPerSec: 0.01 });
  try {
    const u = new URL(`http://127.0.0.1:${limited.port}/mcp`);
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await rawInit(u, pat)).status);
    assert.deepEqual(codes, [200, 200, 429]);
  } finally {
    await limited.close();
  }
});

test('SR-06: tool calls are gated per session with a bounded queue (extra calls get busy, not memory)', { skip }, async () => {
  const host = await startHttpHost({ apiUrl: st.api, host: '127.0.0.1', port: 0, structured: false, callsPerSession: 1, callsQueuedPerSession: 1 });
  const url = new URL(`http://127.0.0.1:${host.port}/mcp`);
  try {
    const { sid } = await rawInit(url, pat);
    const open = await rawPost(url, pat, sid!, callMsg(2, 'open_page', { fileId: file.fileId }));
    assert.equal(open.messages[0].result.isError, undefined, JSON.stringify(open.messages[0]));
    // One JSON-RPC batch of 4 calls: 1 runs, 1 waits, 2 are refused at once.
    const batch = await rawPost(url, pat, sid!, [10, 11, 12, 13].map((id) => callMsg(id, 'get_outline', { maxNodes: 5 })));
    const texts = batch.messages.map((m) => m.result.content[0].text as string);
    assert.equal(texts.length, 4);
    assert.equal(texts.filter((t) => t.startsWith('busy: 1 calls are already running on this MCP session')).length, 2, texts.join('\n'));
    assert.equal(texts.filter((t) => t.startsWith('seq ')).length, 2, texts.join('\n'));
  } finally {
    await host.close();
  }
});
