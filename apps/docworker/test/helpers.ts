// Test helpers: per-run database seeding (tenant + page with the seq-0 empty snapshot, as the API writes it),
// a journal writer that mimics the realtime tier (page_ops rows + pages.head_seq/tail_*), and a generator of
// random valid batches checked against a reference Doc (the ground truth "replay of the journal").

import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createDoc, emptyPageSnapshot, emptyPageStructure, SNAPSHOT_FORMAT, type Doc } from '@linorahq/doc';
import { createLogger, generateTokenKey, parseTokenKeys, signToken, type TokenKeyring } from '@linorahq/server-common';
import type { TestDatabase } from '@linorahq/server-common/testing';
import {
  ByteWriter,
  DOC_RULES_VERSION,
  NodeKind,
  OpKind,
  Prop,
  REALTIME_TOKEN_TTL_S,
  makeNodeId,
  writeOps,
  type NodeId,
  type Op,
  type PropValue,
} from '@linorahq/shared';
import type { CompactorConfig, WorkerConfig } from '../src/config.ts';

export const quietLog = createLogger({ name: 'test', level: (process.env.LINORA_TEST_LOG as 'debug') ?? 'silent' });

export interface Tenant {
  userId: string;
  projectId: string;
  fileId: string;
  pageId: string;
}

let n = 0;

/** user + project + file + page, with the canonical empty snapshot at seq 0 (ADR 0305). */
export async function seedTenant(db: TestDatabase): Promise<Tenant> {
  const sql = db.sql;
  const k = ++n;
  const [u] = await sql<{ id: string }[]>`insert into users (email, name, password_hash) values (${`dw${k}-${randomUUID()}@test`}, ${`User ${k}`}, 'x') returning id`;
  const [p] = await sql<{ id: string }[]>`insert into projects (name, created_by) values ('P', ${u.id}) returning id`;
  await sql`insert into project_members (project_id, user_id, role) values (${p.id}, ${u.id}, 'owner')`;
  const [f] = await sql<{ id: string }[]>`insert into files (project_id, name, created_by) values (${p.id}, 'F', ${u.id}) returning id`;
  const t = { userId: u.id, projectId: p.id, fileId: f.id, pageId: '' };
  t.pageId = await addPage(db, t);
  return t;
}

export async function addPage(db: TestDatabase, t: { fileId: string }): Promise<string> {
  const sql = db.sql;
  const [pg] = await sql<{ id: string }[]>`insert into pages (file_id, name, sort_key) values (${t.fileId}, 'Page', ${'a' + Math.random().toString(36).slice(2, 8)}) returning id`;
  const raw = emptyPageSnapshot();
  const gz = gzipSync(raw);
  const structGz = gzipSync(emptyPageStructure());
  const hash = createHash('sha256').update(raw).digest();
  await sql`insert into page_snapshots (page_id, seq, format, codec, rules_version, node_count, raw_bytes, stored_bytes, struct_bytes, blob_key, content_hash)
    values (${pg.id}, 0, ${SNAPSHOT_FORMAT}, 1, ${DOC_RULES_VERSION}, 1, ${raw.length}, ${gz.length}, ${structGz.length}, null, ${hash})`;
  await sql`insert into page_snapshot_chunks (page_id, seq, part, idx, data) values (${pg.id}, 0, 0, 0, ${gz}), (${pg.id}, 0, 1, 0, ${structGz})`;
  return pg.id;
}

export function encodeOps(ops: readonly Op[]): Uint8Array {
  const w = new ByteWriter();
  writeOps(w, ops);
  return w.finish();
}

export interface Batch {
  seq: number;
  client: number;
  ops: Op[];
}

/** Appends sequenced batches to page_ops like a realtime room owner (plus the batched pages update). */
export async function journal(db: TestDatabase, t: Tenant, batches: readonly Batch[], opts: { pageId?: string; createdAt?: Date } = {}): Promise<void> {
  const pageId = opts.pageId ?? t.pageId;
  let ops = 0;
  let bytes = 0;
  let deletes = 0;
  let head = 0;
  const CHUNK = 500;
  for (let i = 0; i < batches.length; i += CHUNK) {
    const part = batches.slice(i, i + CHUNK);
    const rows = part.map((b) => {
      const enc = encodeOps(b.ops);
      ops += b.ops.length;
      bytes += enc.length;
      for (const op of b.ops) if (op.k === OpKind.DELETE) deletes++;
      head = Math.max(head, b.seq);
      return { page_id: pageId, seq: b.seq, client_id: b.client, client_seq: b.seq, user_id: t.userId, rules_version: DOC_RULES_VERSION, ops: Buffer.from(enc), created_at: opts.createdAt ?? new Date() };
    });
    await db.sql`insert into page_ops ${db.sql(rows, 'page_id', 'seq', 'client_id', 'client_seq', 'user_id', 'rules_version', 'ops', 'created_at')}`;
  }
  await db.sql`update pages set head_seq = greatest(head_seq, ${head}), tail_ops = tail_ops + ${ops}, tail_bytes = tail_bytes + ${bytes}, tail_deletes = tail_deletes + ${deletes}, last_op_at = greatest(last_op_at, ${opts.createdAt ?? new Date()}) where id = ${pageId}`;
}

// ---------------------------------------------------------------- random valid batches

export function rng(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS = [NodeKind.RECT, NodeKind.ELLIPSE, NodeKind.TEXT, NodeKind.FRAME, NodeKind.GROUP, NodeKind.PATH, NodeKind.LINE, NodeKind.STAR];

/**
 * Generates batches of random ops that the reference doc accepts (each op is applied to `ref` as a local edit
 * and kept only if accepted), covering CREATE, SET (all prop families, reparent), DELETE, CREATE_BULK
 * (duplicate) and RESTORE (undo of a delete, also by another client: tombstone rule).
 */
export class OpGen {
  readonly ref: Doc;
  private readonly r: () => number;
  private readonly counters = new Map<number, number>();
  private readonly clients: number[];
  private live: NodeId[] = [0];
  private undo: Op[][] = [];
  seq = 0;

  constructor(pageId: string, seed: number, clients = [1, 2, 3], ref?: Doc) {
    this.ref = ref ?? createDoc(pageId, { trackChanges: false });
    this.seq = this.ref.seq;
    this.r = rng(seed);
    this.clients = clients;
  }

  private pick<T>(a: readonly T[]): T {
    return a[Math.floor(this.r() * a.length)];
  }

  private newId(client: number): NodeId {
    const c = (this.counters.get(client) ?? 0) + 1;
    this.counters.set(client, c);
    return makeNodeId(client, c);
  }

  private container(): NodeId {
    for (let i = 0; i < 8; i++) {
      const id = this.pick(this.live);
      const k = this.ref.kindOf(id);
      if (k === NodeKind.PAGE || k === NodeKind.FRAME || k === NodeKind.GROUP) return id;
    }
    return 0;
  }

  private props(kind: number): PropValue[] {
    const r = this.r;
    const p: PropValue[] = [
      { p: Prop.X, v: Math.fround(r() * 2000 - 500) },
      { p: Prop.Y, v: Math.fround(r() * 2000 - 500) },
      { p: Prop.W, v: Math.fround(kind === NodeKind.LINE ? r() * 300 : 1 + r() * 300) },
      { p: Prop.H, v: Math.fround(kind === NodeKind.LINE ? 0 : 1 + r() * 300) },
    ];
    if (r() < 0.6) p.push({ p: Prop.NAME, v: `${['Button', 'Card', 'Hero', 'Icon', 'Label'][Math.floor(r() * 5)]} ${Math.floor(r() * 1000)}` });
    if (kind !== NodeKind.GROUP && kind !== NodeKind.LINE && kind !== NodeKind.PATH && r() < 0.8) p.push({ p: Prop.FILL, v: (Math.floor(r() * 0xffffff) | 0xff000000) >>> 0 });
    if (r() < 0.2) p.push({ p: Prop.ROTATION, v: Math.fround(r() * 6) });
    if (r() < 0.2) p.push({ p: Prop.OPACITY, v: Math.fround(Math.round(r() * 255) / 255) });
    if (kind === NodeKind.TEXT) p.push({ p: Prop.TEXT, v: `Hello ${Math.floor(r() * 1e6)} — ünïcødé` }, { p: Prop.FONT_SIZE, v: Math.fround(8 + r() * 40) });
    if (kind === NodeKind.PATH) p.push({ p: Prop.POINTS, v: Float32Array.from({ length: 8 }, () => Math.fround(r() * 100)) });
    if (kind === NodeKind.FRAME && r() < 0.5) p.push({ p: Prop.CLIP_CONTENT, v: true }, { p: Prop.CORNER_RADIUS, v: Math.fround(r() * 16) });
    if ((kind === NodeKind.RECT || kind === NodeKind.STAR) && r() < 0.3) p.push({ p: Prop.STROKE, v: 0xff000000 >>> 0 }, { p: Prop.STROKE_WIDTH, v: 2 });
    return p;
  }

  private candidate(client: number): Op | null {
    const r = this.r();
    const ref = this.ref;
    if (r < 0.35 || this.live.length < 4) {
      const kind = this.pick(KINDS);
      const parent = this.container();
      const last = ref.lastChild(ref.handleOf(parent));
      const key = ref.keyBetween(parent, last >= 0 ? ref.idOf(last) : null, null);
      return { k: OpKind.CREATE, id: this.newId(client), kind: kind as never, parent, key, props: this.props(kind) };
    }
    const target = this.pick(this.live);
    if (target === 0) return null;
    if (r < 0.7) {
      const kind = ref.kindOf(target);
      const props = this.props(kind).filter(() => this.r() < 0.5);
      return props.length ? { k: OpKind.SET, id: target, props } : null;
    }
    if (r < 0.78) {
      const parent = this.container();
      const first = ref.firstChild(ref.handleOf(parent));
      const key = ref.keyBetween(parent, null, first >= 0 ? ref.idOf(first) : null);
      return { k: OpKind.SET, id: target, props: [{ p: Prop.PARENT_INDEX, v: { parent, key } }] };
    }
    if (r < 0.88) return { k: OpKind.DELETE, ids: [target] };
    if (r < 0.95) {
      const parent = this.container();
      try {
        const block = ref.encodeSubtrees([target], { parent, afterKey: null, newId: () => this.newId(client), dx: 10, dy: 10 });
        return { k: OpKind.CREATE_BULK, block };
      } catch {
        return null;
      }
    }
    const u = this.undo.pop();
    return u && u.length === 1 ? u[0] : null;
  }

  /** Next sequenced batch (1..maxOps accepted ops, one client). */
  batch(maxOps = 5): Batch {
    const client = this.pick(this.clients);
    const ops: Op[] = [];
    const want = 1 + Math.floor(this.r() * maxOps);
    for (let tries = 0; ops.length < want && tries < want * 6; tries++) {
      const op = this.candidate(client);
      if (!op) continue;
      const res = this.ref.apply([op], { origin: 'local', client, inverse: op.k === OpKind.DELETE });
      if (res.rejected.length) continue;
      ops.push(op);
      if (op.k === OpKind.DELETE && res.inverse) this.undo.push(res.inverse);
      this.refreshLive(op);
    }
    if (!ops.length) {
      const id = this.newId(client);
      const op: Op = { k: OpKind.CREATE, id, kind: NodeKind.RECT, parent: 0, key: this.ref.keyBetween(0, lastId(this.ref), null), props: this.props(NodeKind.RECT) };
      this.ref.apply([op], { origin: 'local', client });
      ops.push(op);
      this.live.push(id);
    }
    this.seq++;
    this.ref.seq = this.seq;
    return { seq: this.seq, client, ops };
  }

  batches(count: number, maxOps = 5): Batch[] {
    const out: Batch[] = [];
    for (let i = 0; i < count; i++) out.push(this.batch(maxOps));
    return out;
  }

  private refreshLive(op: Op): void {
    if (op.k === OpKind.CREATE) this.live.push(op.id);
    else if (op.k === OpKind.DELETE || op.k === OpKind.CREATE_BULK || op.k === OpKind.RESTORE) {
      const ids: NodeId[] = [];
      this.ref.forEachPreorder(0, (h) => void ids.push(this.ref.idOf(h)));
      this.live = ids;
    }
  }
}

function lastId(doc: Doc): NodeId | null {
  const l = doc.lastChild(0);
  return l >= 0 ? doc.idOf(l) : null;
}

// ---------------------------------------------------------------- configs and tokens

export function testKeys(): { raw: string; ring: TokenKeyring } {
  const raw = generateTokenKey('t1');
  return { raw, ring: parseTokenKeys(raw) };
}

export function workerConfig(db: TestDatabase, ring: TokenKeyring, blobDir: string, over: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    server: { nodeEnv: 'test', logLevel: 'silent', databaseUrl: db.url, tokenKeys: ring, blobDir, blob: { kind: 'local', dir: blobDir } },
    host: '127.0.0.1',
    port: 0,
    metricsPort: -1,
    metricsHost: '127.0.0.1',
    maxBytes: 256 * 1024 * 1024,
    rssLimitBytes: 4 * 1024 * 1024 * 1024,
    realtimeUrl: '',
    dbPool: 4,
    minSeqWaitMs: 2000,
    renderTimeoutMs: 5000,
    findBudgetMs: 100,
    queryTimeoutMs: 2000,
    rasterRssLimitBytes: 512 * 1024 * 1024,
    ...over,
  };
}

export function compactorConfig(db: TestDatabase, blobDir: string, over: Partial<CompactorConfig> = {}): CompactorConfig {
  return {
    server: { nodeEnv: 'test', logLevel: 'silent', databaseUrl: db.url, tokenKeys: null, blobDir, blob: { kind: 'local', dir: blobDir } },
    host: '127.0.0.1',
    metricsPort: -1,
    metricsHost: '127.0.0.1',
    maxBytes: 2 * 1024 * 1024 * 1024,
    maxJobs: 0,
    pollMs: 50,
    store: 'blob',
    minNodes: 0,
    tailOps: 1,
    tailBytes: 1,
    tailAgeS: 600,
    deleteMinNodes: 20_000,
    deleteQuietS: 2,
    deleteIntervalS: 5,
    deleteIntervalUsPerNode: 15,
    leaseS: 30,
    cleanupMs: 3_600_000,
    workerId: `test-${randomUUID().slice(0, 8)}`,
    ...over,
  };
}

export function apiToken(ring: TokenKeyring, fileId: string, svc: 'api' | 'docworker' = 'api', ttl = 60): string {
  const now = Math.floor(Date.now() / 1000);
  return signToken(ring, { typ: 'svc', v: 1, svc, fid: fileId, iat: now - 1, exp: now + (ttl > 0 ? ttl : REALTIME_TOKEN_TTL_S) });
}

/** HTTP call to a worker as the API would make it. */
export async function call(port: number, t: { fileId: string; pageId: string }, route: string, opts: { token?: string | null; body?: unknown; query?: Record<string, string | number> } = {}): Promise<{ status: number; headers: Headers; json: any; bytes: Uint8Array }> {
  const qs = opts.query ? '?' + new URLSearchParams(Object.entries(opts.query).map(([k, v]) => [k, String(v)])).toString() : '';
  const headers: Record<string, string> = {};
  if (opts.token !== null && opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${port}/v1/files/${t.fileId}/pages/${t.pageId}/${route}${qs}`, {
    method: opts.body !== undefined ? 'POST' : 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  let json: any = null;
  if ((res.headers.get('content-type') ?? '').includes('json')) json = JSON.parse(Buffer.from(bytes).toString('utf8'));
  return { status: res.status, headers: res.headers, json, bytes };
}

export function hex(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}
