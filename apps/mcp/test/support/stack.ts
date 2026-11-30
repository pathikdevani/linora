// A local stack for end-to-end tests and benches: realtime, API and (when it starts) a doc worker, each
// as a child process of the real app entry point, on a per-run database (ADR 0018). The MCP adapter talks
// to it exactly as in production: HTTP /v1 with a PAT and the realtime WebSocket. Tests import nothing
// from the server apps.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createTestDatabase, databaseUnavailable, type TestDatabase } from '@linorahq/server-common/testing';

const ROOT = resolve(import.meta.dirname, '../../../..');
const ORIGIN = 'http://app.test';

export const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });

interface Proc {
  name: string;
  child: ChildProcess;
  out: () => string;
}

function start(name: string, file: string, args: string[], env: Record<string, string>): Proc {
  const child = spawn(process.execPath, [join(ROOT, file), ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  let out = '';
  const keep = (d: Buffer) => {
    out += d.toString();
    if (out.length > 20_000) out = out.slice(-10_000);
  };
  child.stdout!.on('data', keep);
  child.stderr!.on('data', keep);
  return { name, child, out: () => out };
}

async function waitHttp(p: Proc, url: string, timeoutMs = 15_000): Promise<string | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (p.child.exitCode !== null) return `${p.name} exited (${p.child.exitCode}): ${p.out().slice(-600)}`;
    try {
      const r = await fetch(url);
      await r.body?.cancel();
      if (r.status < 500) return null;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return `${p.name} not ready after ${timeoutMs} ms: ${p.out().slice(-600)}`;
}

async function stopProc(p: Proc) {
  if (p.child.exitCode !== null) return;
  p.child.kill('SIGTERM');
  await Promise.race([new Promise((r) => p.child.once('exit', r)), new Promise((r) => setTimeout(r, 5000))]);
  if (p.child.exitCode === null) p.child.kill('SIGKILL');
}

export interface Stack {
  api: string;
  realtime: string;
  /** null when the doc-worker tier could not start (query tools then answer `unavailable`). */
  docworker: string | null;
  docworkerWhy: string | null;
  db: TestDatabase;
  stop(): Promise<void>;
}

/** Why the stack cannot run here (for test skips), or false. */
export async function stackSkip(): Promise<string | false> {
  return (await databaseUnavailable()) ?? false;
}

export async function startStack(opts: { docworker?: boolean } = {}): Promise<Stack> {
  const db = await createTestDatabase();
  const keys = `t1:${randomBytes(32).toString('base64')}`;
  const blobDir = mkdtempSync(join(tmpdir(), 'linora-mcp-blobs-'));
  const base = { NODE_ENV: 'test', LINORA_LOG_LEVEL: 'error', DATABASE_URL: db.url, LINORA_TOKEN_KEYS: keys, LINORA_BLOB_DIR: blobDir };
  const procs: Proc[] = [];
  const stopAll = async () => {
    for (const p of procs.reverse()) await stopProc(p);
    await db.drop().catch(() => undefined);
    rmSync(blobDir, { recursive: true, force: true });
  };
  try {
    const rtPort = await freePort();
    const rtMetrics = await freePort();
    const rt = start('realtime', 'apps/realtime/src/main.ts', [], { ...base, LINORA_REALTIME_PORT: String(rtPort), LINORA_REALTIME_METRICS_PORT: String(rtMetrics), LINORA_REALTIME_HOST: '127.0.0.1' });
    procs.push(rt);
    const rtWhy = await waitHttp(rt, `http://127.0.0.1:${rtMetrics}/metrics`);
    if (rtWhy) throw new Error(rtWhy);
    const realtime = `ws://127.0.0.1:${rtPort}`;

    let docworker: string | null = null;
    let docworkerWhy: string | null = 'not requested';
    if (opts.docworker !== false) {
      const dwPort = await freePort();
      const dwMetrics = await freePort();
      const dw = start('docworker', 'apps/docworker/src/main.ts', ['--mode=worker'], { ...base, LINORA_DOCWORKER_PORT: String(dwPort), LINORA_DOCWORKER_METRICS_PORT: String(dwMetrics), LINORA_DOCWORKER_HOST: '127.0.0.1', LINORA_REALTIME_INTERNAL_URL: realtime });
      procs.push(dw);
      docworkerWhy = await waitHttp(dw, `http://127.0.0.1:${dwMetrics}/healthz`, 10_000);
      if (!docworkerWhy) docworker = `http://127.0.0.1:${dwPort}`;
      else await stopProc(dw);
    }

    const apiPort = await freePort();
    const api = start('api', 'apps/api/src/main.ts', [], {
      ...base,
      LINORA_API_PORT: String(apiPort),
      LINORA_API_HOST: '127.0.0.1',
      LINORA_API_METRICS_PORT: '0',
      LINORA_REALTIME_URL: realtime,
      LINORA_DOCWORKER_URLS: docworker ?? '',
      LINORA_ALLOWED_ORIGINS: ORIGIN,
      LINORA_API_RATE_IP_PER_SEC: '100000',
      LINORA_API_RATE_IP_BURST: '100000',
      LINORA_API_RATE_USER_PER_SEC: '100000',
      LINORA_API_RATE_USER_BURST: '100000',
      LINORA_API_RATE_TOKEN_PER_SEC: '100000',
      LINORA_API_RATE_TOKEN_BURST: '100000',
      LINORA_API_AUTH_BURST: '10000',
    });
    procs.push(api);
    const apiUrl = `http://127.0.0.1:${apiPort}`;
    const apiWhy = await waitHttp(api, `${apiUrl}/v1/me`);
    if (apiWhy) throw new Error(apiWhy);
    return { api: apiUrl, realtime, docworker, docworkerWhy, db, stop: stopAll };
  } catch (err) {
    await stopAll();
    throw err;
  }
}

// ---------------------------------------------------------------- public-API helpers (a person in the web app)

export interface Person {
  email: string;
  name: string;
  cookie: string;
  csrf: string;
  userId: string;
}

async function json(res: Response): Promise<any> {
  const t = await res.text();
  return t ? JSON.parse(t) : null;
}

export async function signup(api: string, name: string): Promise<Person> {
  const email = `${name.toLowerCase().replace(/\W/g, '')}-${randomBytes(4).toString('hex')}@example.test`;
  const res = await fetch(`${api}/v1/auth/signup`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify({ email, password: 'correct horse battery', name }) });
  if (res.status !== 200) throw new Error(`signup ${res.status}: ${await res.text()}`);
  const body = await json(res);
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  return { email, name, cookie, csrf: res.headers.get('x-csrf-token') ?? '', userId: body.user.id };
}

/** Session-authenticated call (as the browser). */
export async function asPerson(api: string, p: Person, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: { cookie: p.cookie, origin: ORIGIN, 'x-csrf-token': p.csrf, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status >= 300) throw new Error(`${method} ${path} -> ${res.status}: ${await res.text()}`);
  return json(res);
}

export async function makePat(api: string, p: Person, scopes: string[] = ['files:read', 'files:write']): Promise<string> {
  const r = await asPerson(api, p, 'POST', '/v1/tokens', { name: 'mcp test', scopes });
  return r.secret as string;
}

export async function projectWithFile(api: string, p: Person, name = 'MCP test'): Promise<{ projectId: string; fileId: string; pageId: string }> {
  const project = await asPerson(api, p, 'POST', '/v1/projects', { name });
  const file = await asPerson(api, p, 'POST', `/v1/projects/${project.id}/files`, { name: `${name} file` });
  return { projectId: project.id, fileId: file.file.id, pageId: file.pages[0].id };
}

export async function addMember(api: string, owner: Person, projectId: string, email: string, role: 'editor' | 'viewer'): Promise<void> {
  await asPerson(api, owner, 'POST', `/v1/projects/${projectId}/members`, { email, role });
}
