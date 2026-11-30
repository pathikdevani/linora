// Streamable HTTP transport host (hosted agents). Every request carries the agent's PAT in
// `Authorization: Bearer linora_pat_...`; a session is created on `initialize` after the PAT is checked against
// the API (GET /v1/me, cached per token for 30 s), and every later request on that session must present the
// same token (compared by SHA-256). One AgentSession (and realtime connection) per MCP session.
//
// Capacity (ADR 0603): nothing a client sends is buffered before it is authenticated as far as it can be
// (PAT format, then session + token hash); bodies are capped while streaming (1 MiB, 64 KiB before a
// session exists) and share a process-wide byte budget; the rest of a refused upload is discarded, never
// buffered (bounded, then the connection is cut); initialize is rate-limited per client address;
// sessions are capped per token, per user and in total (idle ones evicted first); tool calls are gated per
// session and per user with bounded queues; idle sessions expire. API calls forward the agent's address
// (X-Forwarded-For) so the API's per-IP limits see agents, not this host.

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ApiClient } from './api.ts';
import { ToolError } from './errors.ts';
import { ByteBudget, Gate, KeyedBuckets, TtlCache } from './limits.ts';
import { AgentSession } from './session.ts';
import { createMcpServer } from './server.ts';

/** Same shape the API accepts (apps/api credentials PAT_RE): anything else is refused without a round trip. */
export const PAT_RE = /^linora_pat_[A-Za-z0-9_-]{43}$/;

export const HTTP_DEFAULTS = {
  idleMs: 30 * 60_000,
  maxSessions: 1000,
  maxSessionsPerToken: 10,
  /** A user may hold 100 PATs; this bounds all of them together. */
  maxSessionsPerUser: 20,
  /** Global eviction only takes sessions idle at least this long. */
  evictIdleMs: 5 * 60_000,
  /** Largest request body on a session. The 10,000-node benchmark tree is 923,066 bytes. */
  maxBodyBytes: 1024 * 1024,
  /** Largest body before a session exists (initialize is a few hundred bytes). */
  initBodyBytes: 64 * 1024,
  /** Request bodies being read at once, process-wide. */
  bodyBudgetBytes: 64 * 1024 * 1024,
  callsPerSession: 4,
  callsQueuedPerSession: 16,
  callsPerUser: 16,
  callsQueuedPerUser: 64,
  initPerIpPerSec: 2,
  initPerIpBurst: 20,
  meCacheMs: 30_000,
  trustProxy: 0,
};

export interface HttpHostOptions extends Partial<typeof HTTP_DEFAULTS> {
  apiUrl: string;
  host: string;
  port: number;
  structured: boolean;
  /** Realtime origin override for every session (LINORA_MCP_REALTIME_URL, ADR 0604). */
  realtimeUrl?: string;
  /** open_page's bounded wait (LINORA_MCP_JOIN_TIMEOUT_MS). */
  joinTimeoutMs?: number;
  log?: (msg: string) => void;
  /** Tests: fetch used for every API call (initialize checks and sessions). */
  fetch?: typeof fetch;
}

interface Entry {
  id: string;
  transport: StreamableHTTPServerTransport;
  session: AgentSession;
  tokenHash: Buffer;
  tokenKey: string;
  userId: string;
  gate: Gate;
}

type Who = { userId: string } | { status: number; message: string };

const sha = (s: string) => createHash('sha256').update(s).digest();
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const IP_RE = /^[0-9a-fA-F:.]{2,45}$/;

function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  const m = h ? /^Bearer\s+(\S+)$/i.exec(h) : null;
  return m ? m[1] : null;
}

/**
 * The agent's address chain as seen here: forwarded entries (well-formed, last 8) plus the socket peer. The
 * client address for this host's own limits is `trustProxy` hops from the right (the API's rule).
 */
export function peerChain(req: IncomingMessage, trustProxy: number): { ip: string; forwarded: string } {
  const sock = req.socket.remoteAddress ?? '0.0.0.0';
  const raw = req.headers['x-forwarded-for'];
  const inbound = (Array.isArray(raw) ? raw.join(',') : (raw ?? '')).split(',').map((s) => s.trim()).filter((s) => IP_RE.test(s)).slice(-8);
  const chain = [...inbound, sock];
  const ip = trustProxy > 0 ? chain[Math.max(0, chain.length - 1 - trustProxy)] : sock;
  return { ip, forwarded: chain.join(', ') };
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }).end(JSON.stringify(body));
}

/** Upload bytes discarded after a refusal (never buffered) before the connection is cut. */
const DRAIN_BYTES = 8 * 1024 * 1024;
const DRAIN_MS = 10_000;

/**
 * After answering a request whose body was not (fully) read: discard the rest of the upload so the client
 * can read the answer instead of a reset, and cut the connection once DRAIN_BYTES or DRAIN_MS is exceeded.
 */
function discardRest(req: IncomingMessage): void {
  if (req.complete || (req.headers['content-length'] === undefined && req.headers['transfer-encoding'] === undefined)) return;
  let n = 0;
  const cut = () => req.socket.destroy();
  const timer = setTimeout(cut, DRAIN_MS);
  timer.unref();
  req.on('data', (c: Buffer) => {
    n += c.length;
    if (n > DRAIN_BYTES) {
      clearTimeout(timer);
      cut();
    }
  });
  req.once('end', () => clearTimeout(timer));
  req.once('close', () => clearTimeout(timer));
  req.resume();
}

/** JSON-RPC error answer (the unread rest of the request body is discarded, bounded). */
function rpcError(req: IncomingMessage, res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) {
  sendJson(res, status, { jsonrpc: '2.0', error: { code: status === 401 ? -32001 : -32000, message }, id: null }, headers);
  discardRest(req);
}

type Body = { ok: true; value: unknown } | { ok: false; status: number; message: string };

/**
 * Reads a JSON body of at most `max` bytes. A declared Content-Length over the cap is refused before a byte
 * is read; otherwise reading stops at the first chunk past the cap (the rest is never buffered). Bytes held
 * count against the shared budget until the body is parsed.
 */
function readBody(req: IncomingMessage, max: number, budget: ByteBudget): Promise<Body> {
  const tooLarge: Body = { ok: false, status: 413, message: `request body over ${max} bytes; split the call (create_nodes: the outer frame first, then its contents with parentId; update_nodes: fewer updates per call)` };
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) return Promise.resolve(tooLarge);
  return new Promise<Body>((resolve) => {
    const chunks: Buffer[] = [];
    let n = 0;
    let settled = false;
    const finish = (b: Body) => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      budget.give(n);
      if (!req.complete) req.pause(); // the refusal path resumes it to discard the rest
      resolve(b);
    };
    const onData = (c: Buffer) => {
      if (n + c.length > max) return finish(tooLarge);
      if (!budget.take(c.length)) return finish({ ok: false, status: 503, message: 'the MCP host is reading too many requests at once; retry in a second' });
      n += c.length;
      chunks.push(c);
    };
    const onEnd = () => {
      if (!n) return finish({ ok: true, value: undefined });
      let value: unknown;
      try {
        value = JSON.parse(Buffer.concat(chunks, n).toString('utf8'));
      } catch {
        return finish({ ok: false, status: 400, message: 'invalid JSON body' });
      }
      finish({ ok: true, value });
    };
    const onError = () => finish({ ok: false, status: 400, message: 'request body could not be read' });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function busyResult(what: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: `busy: ${what}. Fix: wait for your earlier calls to finish, then retry (or send fewer calls in parallel)` }] };
}

export interface HttpHost {
  server: HttpServer;
  port: number;
  sessions(): number;
  /** Bytes of request bodies being read right now (tests). */
  bodyBytesInFlight(): number;
  close(): Promise<void>;
}

export async function startHttpHost(opts: HttpHostOptions): Promise<HttpHost> {
  const o = { ...HTTP_DEFAULTS, ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) } as typeof HTTP_DEFAULTS & HttpHostOptions;
  const sessions = new Map<string, Entry>();
  const userGates = new Map<string, Gate>();
  const budget = new ByteBudget(o.bodyBudgetBytes);
  const initBuckets = new KeyedBuckets(o.initPerIpPerSec, o.initPerIpBurst);
  const meCache = new TtlCache<Who>(o.meCacheMs, 10_000);
  const log = opts.log ?? (() => undefined);
  let boundPort = opts.port;

  const dropSession = (id: string, why: string) => {
    const e = sessions.get(id);
    if (!e) return;
    sessions.delete(id);
    log(`session ${id.slice(0, 8)} ${why} (${sessions.size} active)`);
    e.session.close();
    void e.transport.close().catch(() => undefined);
  };

  const userGate = (userId: string) => {
    let g = userGates.get(userId);
    if (!g) userGates.set(userId, (g = new Gate(o.callsPerUser, o.callsQueuedPerUser)));
    return g;
  };

  /** Least recently used session matching `pick` with no call running or queued (and idle >= minIdleMs). */
  const lruIdle = (pick: (e: Entry) => boolean, minIdleMs = 0): Entry | null => {
    let best: Entry | null = null;
    const cutoff = Date.now() - minIdleMs;
    for (const e of sessions.values()) {
      if (!pick(e) || e.gate.busy || e.session.lastUsed > cutoff) continue;
      if (!best || e.session.lastUsed < best.session.lastUsed) best = e;
    }
    return best;
  };

  /** Makes room for one more session of this token/user; null when there is room, else the refusal. */
  const makeRoom = (tokenKey: string, userId: string): { status: number; message: string } | null => {
    const limits: [(e: Entry) => boolean, number, string][] = [
      [(e) => e.tokenKey === tokenKey, o.maxSessionsPerToken, 'this token'],
      [(e) => e.userId === userId, o.maxSessionsPerUser, 'this user'],
    ];
    for (const [pick, max, who] of limits) {
      let count = 0;
      for (const e of sessions.values()) if (pick(e)) count++;
      while (count >= max) {
        const victim = lruIdle(pick);
        if (!victim) return { status: 429, message: `${who} already has ${count} MCP sessions with calls in flight (limit ${max}); close one (DELETE /mcp) or retry later` };
        dropSession(victim.id, `evicted (${who} at ${max} sessions)`);
        count--;
      }
    }
    while (sessions.size >= o.maxSessions) {
      const victim = lruIdle(() => true, o.evictIdleMs);
      if (!victim) return { status: 503, message: 'too many MCP sessions on this host; retry later' };
      dropSession(victim.id, 'evicted (host at its session limit)');
    }
    return null;
  };

  const whoAmI = async (token: string, tokenKey: string, forwarded: string): Promise<Who> => {
    const hit = meCache.get(tokenKey);
    if (hit) return hit;
    const api = new ApiClient(opts.apiUrl, token, { ...(opts.fetch ? { fetch: opts.fetch } : {}), retryBudgetMs: 2000 });
    api.forwardedFor = forwarded;
    try {
      const me = await api.call('me');
      const who = { userId: me.user.id };
      meCache.set(tokenKey, who);
      return who;
    } catch (err) {
      const e = err as ToolError;
      if (e.code !== 'unauthorized') return { status: 502, message: `API check failed: ${e.message}` };
      const who = { status: 401, message: 'invalid, expired or revoked personal access token' };
      meCache.set(tokenKey, who);
      return who;
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/healthz') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    if (url.pathname !== '/mcp') {
      sendJson(res, 404, { error: 'not_found', message: 'MCP endpoint is /mcp' });
      return discardRest(req);
    }
    const token = bearer(req);
    if (!token) return rpcError(req, res, 401, 'missing Authorization: Bearer <personal access token>', { 'www-authenticate': 'Bearer' });
    if (!PAT_RE.test(token)) return rpcError(req, res, 401, 'not a personal access token (linora_pat_ followed by 43 characters)', { 'www-authenticate': 'Bearer error="invalid_token"' });
    const peer = peerChain(req, o.trustProxy);
    const tokenHash = sha(token);
    const sid = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;

    if (sessionId) {
      // Authenticate (session + token hash) before reading anything.
      const e = sessions.get(sessionId);
      if (!e) return rpcError(req, res, 404, 'unknown or expired MCP session; initialize again');
      if (!timingSafeEqual(tokenHash, e.tokenHash)) return rpcError(req, res, 403, 'this session belongs to a different token');
      e.session.lastUsed = Date.now();
      e.session.api.forwardedFor = peer.forwarded;
      let body: unknown;
      if (req.method === 'POST') {
        const b = await readBody(req, o.maxBodyBytes, budget);
        if (!b.ok) return rpcError(req, res, b.status, b.message, b.status === 503 ? { 'retry-after': '1' } : {});
        body = b.value;
      }
      await e.transport.handleRequest(req, res, body);
      return;
    }

    if (req.method !== 'POST') return rpcError(req, res, 400, 'no mcp-session-id: send initialize first');
    const wait = initBuckets.take(peer.ip);
    if (wait > 0) return rpcError(req, res, 429, 'too many MCP initialize requests from this address; retry later', { 'retry-after': String(Math.ceil(wait)) });
    const b = await readBody(req, o.initBodyBytes, budget);
    if (!b.ok) return rpcError(req, res, b.status, b.message);
    if (!isInitializeRequest(b.value)) return rpcError(req, res, 400, 'no mcp-session-id: send initialize first');
    const tokenKey = tokenHash.toString('hex');
    const who = await whoAmI(token, tokenKey, peer.forwarded);
    if ('status' in who) return rpcError(req, res, who.status, who.message, who.status === 401 ? { 'www-authenticate': 'Bearer error="invalid_token"' } : {});
    const refused = makeRoom(tokenKey, who.userId);
    if (refused) return rpcError(req, res, refused.status, refused.message, { 'retry-after': '30' });

    // The entry is registered before any await, so concurrent initializes see it in the caps above.
    const id = randomUUID();
    const session = new AgentSession({
      apiUrl: opts.apiUrl,
      token,
      ...(opts.realtimeUrl ? { realtimeUrl: opts.realtimeUrl } : {}),
      ...(opts.joinTimeoutMs ? { joinTimeoutMs: opts.joinTimeoutMs } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
    session.api.forwardedFor = peer.forwarded;
    const loopback = LOOPBACK.has(o.host);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      onsessioninitialized: () => log(`session ${id.slice(0, 8)} opened (${sessions.size} active)`),
      ...(loopback ? { enableDnsRebindingProtection: true, allowedHosts: [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`] } : {}),
    });
    const entry: Entry = { id, transport, session, tokenHash, tokenKey, userId: who.userId, gate: new Gate(o.callsPerSession, o.callsQueuedPerSession) };
    sessions.set(id, entry);
    transport.onclose = () => {
      if (sessions.get(id) === entry) {
        sessions.delete(id);
        log(`session ${id.slice(0, 8)} closed (${sessions.size} active)`);
      }
      session.close();
    };
    const admit = async (run: () => Promise<CallToolResult>): Promise<CallToolResult> => {
      if (!(await entry.gate.enter())) return busyResult(`${o.callsPerSession} calls are already running on this MCP session and ${o.callsQueuedPerSession} more are waiting`);
      try {
        const ug = userGate(entry.userId);
        if (!(await ug.enter())) return busyResult(`${o.callsPerUser} calls are already running for this user and ${o.callsQueuedPerUser} more are waiting`);
        try {
          return await run();
        } finally {
          ug.leave();
        }
      } finally {
        entry.gate.leave();
      }
    };
    const server = createMcpServer(session, { structured: o.structured, admit });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, b.value);
    } finally {
      // Refused by the transport (e.g. a bad Accept header): no session came of it.
      if (transport.sessionId !== id && sessions.get(id) === entry) dropSession(id, 'not initialized');
    }
  };

  const http = createServer((req, res) => {
    handle(req, res).catch((err) => {
      log(`request failed: ${(err as Error)?.stack ?? err}`);
      if (!res.headersSent) rpcError(req, res, 500, 'internal error');
      else res.end();
    });
  });
  http.headersTimeout = 10_000;
  http.requestTimeout = 30_000;
  const sweep = setInterval(() => {
    const now = Date.now();
    const cutoff = now - o.idleMs;
    for (const [id, e] of sessions) if (!e.gate.busy && e.session.lastUsed < cutoff) dropSession(id, 'expired (idle)');
    const users = new Set([...sessions.values()].map((e) => e.userId));
    for (const [u, g] of userGates) if (!g.busy && !users.has(u)) userGates.delete(u);
    meCache.sweep(now);
    initBuckets.sweep(now);
  }, Math.min(60_000, o.idleMs));
  sweep.unref();
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(opts.port, opts.host, () => resolve());
  });
  boundPort = (http.address() as { port: number }).port;
  return {
    server: http,
    port: boundPort,
    sessions: () => sessions.size,
    bodyBytesInFlight: () => budget.used,
    async close() {
      clearInterval(sweep);
      for (const id of [...sessions.keys()]) dropSession(id, 'closed (host stopping)');
      await new Promise<void>((r) => http.close(() => r()));
      http.closeAllConnections();
    },
  };
}
