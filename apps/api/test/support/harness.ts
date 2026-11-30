// Test harness: a fresh database per test file (ADR 0018), an API instance on an ephemeral port, and a
// small HTTP client that behaves like the web app (cookie jar, Origin, X-CSRF-Token) or a PAT script.
import { createLogger, generateTokenKey, type Sql } from '@linorahq/server-common';
import { createTestDatabase, databaseUnavailable, type TestDatabase } from '@linorahq/server-common/testing';
import { createApi, loadApiConfig, type ApiConfig, type ApiService, type DocWorkerClient, type RealtimeLink } from '../../src/index.ts';

export const ORIGIN = 'http://app.test';
export const dbSkip = (await databaseUnavailable()) ?? false;
/** Cheap argon2 for tests; production parameters are covered by a dedicated test. */
export const TEST_ARGON2 = { memory: 1024, passes: 1, parallelism: 1, tagLength: 32 };

export interface Stack {
  db: TestDatabase;
  api: ApiService;
  cfg: ApiConfig;
  base: string;
  keys: string;
  /** A second API replica on the same database (cross-replica revocation tests). */
  replica(env?: Record<string, string>): Promise<{ api: ApiService; base: string }>;
  stop(): Promise<void>;
}

export function testEnv(dbUrl: string, keys: string, env: Record<string, string> = {}): Record<string, string> {
  return {
    NODE_ENV: 'test',
    LINORA_LOG_LEVEL: 'silent',
    // tests that switch to NODE_ENV=production still run against the dev database (ADR 0906)
    LINORA_ALLOW_DEV_SECRETS: '1',
    DATABASE_URL: dbUrl,
    LINORA_TOKEN_KEYS: keys,
    LINORA_ALLOWED_ORIGINS: ORIGIN,
    LINORA_REALTIME_URL: 'ws://127.0.0.1:9',
    LINORA_API_RATE_IP_PER_SEC: '100000',
    LINORA_API_RATE_IP_BURST: '100000',
    LINORA_API_RATE_USER_PER_SEC: '100000',
    LINORA_API_RATE_USER_BURST: '100000',
    LINORA_API_RATE_TOKEN_PER_SEC: '100000',
    LINORA_API_RATE_TOKEN_BURST: '100000',
    LINORA_API_AUTH_BURST: '10000',
    LINORA_API_RATE_SEARCH_PER_SEC: '100000',
    LINORA_API_RATE_SEARCH_BURST: '100000',
    LINORA_API_RATE_MEMBER_LOOKUP_PER_SEC: '100000',
    LINORA_API_RATE_MEMBER_LOOKUP_BURST: '100000',
    ...env,
  };
}

export async function startStack(opts: { env?: Record<string, string>; realtime?: RealtimeLink; docworkers?: DocWorkerClient | null; sql?: Sql; keys?: string } = {}): Promise<Stack> {
  const db = await createTestDatabase();
  const keys = opts.keys ?? generateTokenKey('t1');
  const log = createLogger({ name: 'api-test', level: 'silent' });
  const extra: ApiService[] = [];
  const start = async (env: Record<string, string>) => {
    const cfg = loadApiConfig(testEnv(db.url, keys, env));
    const api = await createApi(cfg, { sql: opts.sql ?? db.sql, log, argon2: TEST_ARGON2, realtime: opts.realtime, docworkers: opts.docworkers });
    const port = await api.listen(0, '127.0.0.1');
    return { api, cfg, base: `http://127.0.0.1:${port}` };
  };
  const main = await start(opts.env ?? {});
  return {
    db,
    api: main.api,
    cfg: main.cfg,
    base: main.base,
    keys,
    async replica(env = {}) {
      const r = await start({ ...(opts.env ?? {}), ...env });
      extra.push(r.api);
      return r;
    },
    async stop() {
      for (const a of extra) await a.close();
      await main.api.close();
      await db.drop();
    },
  };
}

export interface Res<T = any> {
  status: number;
  body: T;
  headers: Headers;
  raw: Uint8Array;
}

/** HTTP client acting as a browser (cookies + Origin + CSRF header) or as a PAT script (bearer). */
export class Client {
  readonly base: string;
  cookies = new Map<string, string>();
  csrf: string | null = null;
  bearer: string | null = null;
  origin: string | null = ORIGIN;
  sendCsrf = true;

  constructor(base: string) {
    this.base = base;
  }

  static pat(base: string, secret: string): Client {
    const c = new Client(base);
    c.bearer = secret;
    c.origin = null;
    return c;
  }

  async req<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res<T>> {
    const h: Record<string, string> = { ...headers };
    if (this.origin) h.origin = this.origin;
    if (this.bearer) h.authorization = `Bearer ${this.bearer}`;
    if (this.cookies.size) h.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (this.csrf && this.sendCsrf && method !== 'GET') h['x-csrf-token'] = this.csrf;
    let payload: Uint8Array | string | undefined;
    if (body instanceof Uint8Array) payload = body;
    else if (body !== undefined) {
      payload = JSON.stringify(body);
      h['content-type'] ??= 'application/json';
    }
    const r = await fetch(this.base + path, { method, headers: h, body: payload, redirect: 'manual' });
    for (const sc of r.headers.getSetCookie()) {
      const [kv] = sc.split(';');
      const i = kv.indexOf('=');
      const k = kv.slice(0, i);
      const v = kv.slice(i + 1);
      if (/Max-Age=0/.test(sc)) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
    const csrf = r.headers.get('x-csrf-token');
    if (csrf) this.csrf = csrf;
    const raw = new Uint8Array(await r.arrayBuffer());
    const ct = r.headers.get('content-type') ?? '';
    const parsed = ct.includes('json') && raw.length ? JSON.parse(new TextDecoder().decode(raw)) : undefined;
    return { status: r.status, body: parsed as T, headers: r.headers, raw };
  }

  get = <T = any>(path: string, headers?: Record<string, string>) => this.req<T>('GET', path, undefined, headers);
  post = <T = any>(path: string, body?: unknown, headers?: Record<string, string>) => this.req<T>('POST', path, body, headers);
  patch = <T = any>(path: string, body?: unknown) => this.req<T>('PATCH', path, body);
  del = <T = any>(path: string) => this.req<T>('DELETE', path);
}

let userSeq = 0;
/** Signs up a fresh user and returns a logged-in browser client. */
export async function newUser(base: string, name = 'User'): Promise<Client & { email: string; userId: string; password: string }> {
  const c = new Client(base) as Client & { email: string; userId: string; password: string };
  c.email = `u${process.pid}_${userSeq++}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  c.password = 'correct horse battery';
  const r = await c.post('/v1/auth/signup', { email: c.email, password: c.password, name });
  if (r.status !== 200) throw new Error(`signup failed: ${r.status} ${JSON.stringify(r.body)}`);
  c.userId = r.body.user.id;
  return c;
}

/** A project + file owned by `c`. */
export async function newProjectWithFile(c: Client): Promise<{ projectId: string; fileId: string; pageId: string }> {
  const p = await c.post('/v1/projects', { name: 'P' });
  if (p.status !== 200) throw new Error(`createProject: ${p.status} ${JSON.stringify(p.body)}`);
  const f = await c.post(`/v1/projects/${p.body.id}/files`, { name: 'F' });
  if (f.status !== 200) throw new Error(`createFile: ${f.status} ${JSON.stringify(f.body)}`);
  return { projectId: p.body.id, fileId: f.body.file.id, pageId: f.body.pages[0].id };
}

export async function addMember(owner: Client, projectId: string, email: string, role: 'owner' | 'editor' | 'viewer'): Promise<void> {
  const r = await owner.post(`/v1/projects/${projectId}/members`, { email, role });
  if (r.status !== 200) throw new Error(`addMember: ${r.status} ${JSON.stringify(r.body)}`);
}

export async function makePat(c: Client, scopes: string[], projectIds?: string[], expiresInDays?: number): Promise<{ id: string; secret: string }> {
  const r = await c.post('/v1/tokens', { name: 'script', scopes, ...(projectIds ? { projectIds } : {}), ...(expiresInDays ? { expiresInDays } : {}) });
  if (r.status !== 200) throw new Error(`createToken: ${r.status} ${JSON.stringify(r.body)}`);
  return { id: r.body.token.id, secret: r.body.secret };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until `fn` returns true (cross-replica NOTIFY delivery). */
export async function eventually(fn: () => Promise<boolean>, timeoutMs = 2000): Promise<number> {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    if (await fn()) return performance.now() - t0;
    await sleep(10);
  }
  throw new Error('condition not met in time');
}
