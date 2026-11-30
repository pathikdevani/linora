// Test helpers: a realtime instance on ephemeral ports against a per-run database, seeded tenants, token
// minting, and a small WebSocket client (Node's global WebSocket) with a message queue.

import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger, generateTokenKey, parseTokenKeys, signToken, type TokenKeyring } from '@linorahq/server-common';
import { createTestDatabase, type TestDatabase } from '@linorahq/server-common/testing';
import {
  DOC_RULES_VERSION,
  MsgTag,
  PROTOCOL_VERSION,
  REALTIME_PATH,
  REALTIME_TOKEN_TTL_S,
  decodeMsg,
  encodeMsg,
  type BinaryMsg,
  type Op,
  type PresenceUpdate,
  type Role,
  type Scope,
} from '@linorahq/shared';
import { startRealtime, type RealtimeServer } from '../src/supervisor.ts';
import type { RealtimeConfig } from '../src/config.ts';

export interface Tenant {
  userId: string;
  projectId: string;
  fileId: string;
  pageId: string;
}

export interface Harness {
  db: TestDatabase;
  server: RealtimeServer;
  cfg: RealtimeConfig;
  ring: TokenKeyring;
  keys: string;
  url(fileId: string): string;
  close(): Promise<void>;
}

export async function startHarness(
  over: Partial<RealtimeConfig> = {},
  opts: { indexBudget?: number; ringBudget?: number; maxStructureBytes?: number; testHooks?: boolean; listen?: boolean; db?: TestDatabase; databaseUrl?: string } = {},
): Promise<Harness> {
  const db = opts.db ?? (await createTestDatabase());
  const keys = generateTokenKey('t1');
  const ring = parseTokenKeys(keys);
  const blobDir = mkdtempSync(join(tmpdir(), 'linora-rt-blobs-'));
  const cfg: RealtimeConfig = {
    server: { nodeEnv: 'test', logLevel: (process.env.LINORA_TEST_LOG as 'debug') ?? 'error', databaseUrl: opts.databaseUrl ?? db.url, tokenKeys: ring, blobDir, blob: { kind: 'local', dir: blobDir } },
    tokenKeys: keys,
    host: '127.0.0.1',
    port: 0,
    metricsPort: 0,
    metricsHost: '127.0.0.1',
    gateways: 1,
    owners: 2,
    maxConnPerIp: 0,
    trustedProxies: [],
    ringBytes: 1 << 20,
    recheckS: 0,
    ...over,
  };
  const server = await startRealtime(cfg, { log: createLogger({ name: 'realtime', level: cfg.server.logLevel }), ...opts });
  return {
    db,
    server,
    cfg,
    ring,
    keys,
    url: (fileId) => `ws://127.0.0.1:${server.port}${REALTIME_PATH}?file=${fileId}`,
    async close() {
      await server.close();
      if (!opts.db) await db.drop();
    },
  };
}

let userSeq = 0;

/** user + project (membership with `role`) + file + page. */
export async function seedTenant(db: TestDatabase, role: Role = 'editor'): Promise<Tenant> {
  const sql = db.sql;
  const n = ++userSeq;
  const [u] = await sql<{ id: string }[]>`insert into users (email, name, password_hash) values (${`u${n}-${randomUUID()}@test`}, ${`User ${n}`}, 'x') returning id`;
  const [p] = await sql<{ id: string }[]>`insert into projects (name, created_by) values ('P', ${u.id}) returning id`;
  await sql`insert into project_members (project_id, user_id, role) values (${p.id}, ${u.id}, ${role})`;
  const [f] = await sql<{ id: string }[]>`insert into files (project_id, name, created_by) values (${p.id}, 'F', ${u.id}) returning id`;
  const [pg] = await sql<{ id: string }[]>`insert into pages (file_id, name, sort_key) values (${f.id}, 'Page 1', 'a0') returning id`;
  return { userId: u.id, projectId: p.id, fileId: f.id, pageId: pg.id };
}

/** Another member of the tenant's project. */
export async function addMember(db: TestDatabase, t: Tenant, role: Role): Promise<Tenant> {
  const n = ++userSeq;
  const [u] = await db.sql<{ id: string }[]>`insert into users (email, name, password_hash) values (${`m${n}-${randomUUID()}@test`}, ${`Member ${n}`}, 'x') returning id`;
  await db.sql`insert into project_members (project_id, user_id, role) values (${t.projectId}, ${u.id}, ${role})`;
  return { ...t, userId: u.id };
}

export async function addPage(db: TestDatabase, t: Tenant): Promise<string> {
  const [pg] = await db.sql<{ id: string }[]>`insert into pages (file_id, name, sort_key) values (${t.fileId}, 'Page', ${'a' + Math.random().toString(36).slice(2, 8)}) returning id`;
  return pg.id;
}

export function mintToken(
  ring: TokenKeyring,
  t: Tenant,
  o: { role?: Role; scp?: Scope[]; sid?: string; kind?: 'human' | 'agent'; iat?: number; exp?: number; fid?: string; name?: string } = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  return signToken(ring, {
    typ: 'rt',
    v: 1,
    uid: t.userId,
    fid: o.fid ?? t.fileId,
    pid: t.projectId,
    role: o.role ?? 'editor',
    sid: o.sid ?? `s.${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    ...(o.scp ? { scp: o.scp } : {}),
    name: o.name ?? 'Tester',
    kind: o.kind ?? 'human',
    iat: o.iat ?? now - 1,
    exp: o.exp ?? now + REALTIME_TOKEN_TTL_S,
  });
}

export function mintServiceToken(ring: TokenKeyring, fileId: string, svc: 'docworker' | 'api' = 'docworker'): string {
  const now = Math.floor(Date.now() / 1000);
  return signToken(ring, { typ: 'svc', v: 1, svc, fid: fileId, iat: now - 1, exp: now + REALTIME_TOKEN_TTL_S });
}

/** Raw HTTP upgrade attempt: resolves with the response status (101 = accepted). */
export function upgradeStatus(port: number, fileId: string, protocols: string | null): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': Buffer.from(randomUUID().slice(0, 16)).toString('base64'),
    };
    if (protocols !== null) headers['Sec-WebSocket-Protocol'] = protocols;
    const req = request({ host: '127.0.0.1', port, path: `${REALTIME_PATH}?file=${fileId}`, headers });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

export type Incoming = { kind: 'text'; msg: Record<string, any> } | { kind: 'bin'; msg: BinaryMsg; bytes: Uint8Array };

export class Client {
  readonly ws: WebSocket;
  readonly inbox: Incoming[] = [];
  private waiters: (() => void)[] = [];
  closed: { code: number; reason: string } | null = null;
  clientId = 0;
  clientGrant = '';
  welcome: Record<string, any> | null = null;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') this.inbox.push({ kind: 'text', msg: JSON.parse(ev.data) });
      else {
        const bytes = new Uint8Array(ev.data as ArrayBuffer);
        this.inbox.push({ kind: 'bin', msg: decodeMsg(bytes), bytes });
      }
      this.wake();
    };
    ws.onclose = (ev) => {
      this.closed = { code: ev.code, reason: ev.reason };
      this.wake();
    };
  }

  private wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  static connect(url: string, token: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, ['linora.v1', `linora-rt.${token}`]);
      const c = new Client(ws);
      ws.onopen = () => resolve(c);
      ws.onerror = () => reject(new Error('websocket connect failed'));
    });
  }

  /** Waits for (and removes) the first message matching `pred`. */
  async next(pred: (m: Incoming) => boolean, timeoutMs = 5000): Promise<Incoming> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const i = this.inbox.findIndex(pred);
      if (i >= 0) return this.inbox.splice(i, 1)[0];
      if (this.closed) throw new Error(`socket closed (${this.closed.code} ${this.closed.reason}) while waiting`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout; inbox: ${JSON.stringify(this.inbox.map((m) => (m.kind === 'text' ? m.msg : { tag: m.msg.tag })))}`);
      await new Promise<void>((r) => {
        const t = setTimeout(r, left);
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
  }

  async text(type: string, timeoutMs?: number): Promise<Record<string, any>> {
    const m = await this.next((x) => x.kind === 'text' && x.msg.type === type, timeoutMs);
    return (m as { msg: Record<string, any> }).msg;
  }

  async bin<T extends BinaryMsg['tag']>(tag: T, pred: (m: Extract<BinaryMsg, { tag: T }>) => boolean = () => true, timeoutMs?: number): Promise<Extract<BinaryMsg, { tag: T }>> {
    const m = await this.next((x) => x.kind === 'bin' && x.msg.tag === tag && pred(x.msg as Extract<BinaryMsg, { tag: T }>), timeoutMs);
    return m.msg as Extract<BinaryMsg, { tag: T }>;
  }

  /** Resolves when no message matching `pred` arrives within `ms`. */
  async none(pred: (m: Incoming) => boolean, ms = 300): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
    const hit = this.inbox.find(pred);
    if (hit) throw new Error(`unexpected message: ${JSON.stringify(hit.kind === 'text' ? hit.msg : hit.msg.tag)}`);
  }

  sendJson(m: unknown): void {
    this.ws.send(JSON.stringify(m));
  }

  async hello(extra: Record<string, unknown> = {}): Promise<Record<string, any>> {
    this.sendJson({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'test', kind: 'human', version: '0' }, ...extra });
    const w = await this.text('welcome');
    this.welcome = w;
    this.clientId = w.clientId;
    this.clientGrant = w.clientGrant;
    return w;
  }

  private req = 0;

  /** subscribe -> waits for `synced`; returns the room and the messages up to synced. */
  async subscribe(pageId: string, sinceSeq = 0, extra: Record<string, unknown> = {}): Promise<{ room: number; subscribed: Record<string, any>; synced: Record<string, any> }> {
    const req = ++this.req;
    this.sendJson({ type: 'subscribe', req, pageId, sinceSeq, ...extra });
    const subscribed = await this.next((x) => x.kind === 'text' && (x.msg.type === 'subscribed' || x.msg.type === 'error') && x.msg.req === req);
    if (subscribed.kind === 'text' && subscribed.msg.type === 'error') throw Object.assign(new Error(`subscribe failed: ${subscribed.msg.code}`), { code: subscribed.msg.code });
    const room = (subscribed as { msg: Record<string, any> }).msg.room as number;
    const synced = await this.next((x) => x.kind === 'text' && ((x.msg.type === 'synced' && x.msg.room === room) || (x.msg.type === 'error' && x.msg.req === req)));
    if (synced.kind === 'text' && synced.msg.type === 'error') throw Object.assign(new Error(`subscribe failed: ${synced.msg.code}`), { code: synced.msg.code });
    return { room, subscribed: (subscribed as { msg: Record<string, any> }).msg, synced: (synced as { msg: Record<string, any> }).msg };
  }

  sendOps(room: number, clientSeq: number, ops: Op[]): void {
    this.ws.send(encodeMsg({ tag: MsgTag.OPS, room, clientSeq, ops }));
  }

  ack(room: number, clientSeq: number, timeoutMs?: number) {
    return this.bin(MsgTag.ACK, (a) => a.room === room && a.clientSeq === clientSeq, timeoutMs);
  }

  sendPresence(room: number, presence: PresenceUpdate): void {
    this.ws.send(encodeMsg({ tag: MsgTag.PRESENCE, room, presence }));
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((r) => {
      const prev = this.ws.onclose;
      this.ws.onclose = (ev) => {
        prev?.call(this.ws, ev);
        r();
      };
      this.ws.close();
    });
  }
}

export async function connect(h: Harness, t: Tenant, o: Parameters<typeof mintToken>[2] = {}): Promise<Client> {
  const c = await Client.connect(h.url(t.fileId), mintToken(h.ring, t, o));
  await c.hello();
  return c;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** A valid fractional sibling key for index n (integer part only: 'a' + 1 digit, 'b' + 2, 'c' + 3). */
export function key(n: number): string {
  if (n < 62) return 'a' + B62[n];
  if (n < 62 ** 2) return 'b' + B62[Math.floor(n / 62)] + B62[n % 62];
  return 'c' + B62[Math.floor(n / 3844) % 62] + B62[Math.floor(n / 62) % 62] + B62[n % 62];
}
