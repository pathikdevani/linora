// API service configuration (docs/architecture/api.md). Shared settings (DATABASE_URL, LINORA_TOKEN_KEYS, ...)
// come from @linorahq/server-common; everything here is API-specific. Every knob has a production-safe default.

import type { BlockList } from 'node:net';
import { envReader, loadServerConfig, parseTrustedProxies, trimTrailingSlashes, type Env, type EnvReader, type ServerConfig, type TokenKeyring } from '@linorahq/server-common';

export interface BucketSpec {
  /** Sustained tokens per second. */
  perSec: number;
  /** Bucket size (burst). */
  burst: number;
}

export interface ApiConfig {
  server: ServerConfig;
  tokenKeys: TokenKeyring;
  host: string;
  port: number;
  /**
   * Browser origins allowed for credentialed CORS and session-cookie mutations (CSRF Origin check). Normalised
   * like a browser's Origin header: lower-case, no default port.
   */
  allowedOrigins: ReadonlySet<string>;
  /** Secure flag + "__Host-" cookie prefix. Default: production only. */
  cookieSecure: boolean;
  /**
   * LINORA_COOKIE_INSECURE_ORIGINS as Host values (host[:port]): plain-HTTP LAN origins (ADR 0905). With
   * cookieSecure on, a request whose Host is one of these gets the unprefixed cookies without Secure, because
   * browsers drop Secure cookies on a non-secure origin. Every other host keeps "__Host-" + Secure. Empty by default.
   */
  insecureCookieHosts: ReadonlySet<string>;
  /** Public realtime base URL returned in RealtimeTokenRes.url (ws[s]://host[:port]) when no origin rule applies. */
  realtimeUrl: string;
  /**
   * LINORA_REALTIME_SAME_ORIGIN (ADR 0905): each allowed origin -> its own socket base in ws(s) form. A token
   * requested from one of these origins carries that origin's URL instead of `realtimeUrl`. Empty when off.
   */
  realtimeUrlByOrigin: ReadonlyMap<string, string>;
  /** Realtime base URL the API itself connects to for HTTP op forwarding (private network). */
  realtimeInternalUrl: string;
  /** Doc-worker base URLs (consistent hash by pageId). Empty = query routes answer 503. */
  docworkerUrls: readonly string[];
  /** Large-memory doc-worker pool (LINORA_DOCWORKER_LARGE_URLS) for pages above `largePageBytes` (ADR 0706). Empty = none. */
  docworkerLargeUrls: readonly string[];
  /** Estimated load size from which a page goes to the large pool (LINORA_DOCWORKER_LARGE_PAGE_BYTES). */
  largePageBytes: number;
  /**
   * Proxies whose X-Forwarded-For is honoured (LINORA_TRUSTED_PROXIES, IPs/CIDRs; the edge LB, the hosted MCP).
   * null = none: the socket address is the client (SR-06).
   */
  trustedProxies: BlockList | null;
  dbPoolMax: number;
  rate: {
    ip: BucketSpec;
    user: BucketSpec;
    token: BucketSpec;
    /** signup/login per IP. */
    authIp: BucketSpec;
    /** Failed logins per (account, client IP /64): the lockout an attacker can trigger only for themselves (SR-13). */
    loginFail: BucketSpec;
    /** Failed logins per account from anywhere: a loose cap on distributed guessing (SR-13). */
    loginFailEmail: BucketSpec;
    /** nodes/search per user (SR-01: the most expensive doc-worker query). */
    search: BucketSpec;
    /** addMember lookups per user (SR-19: account enumeration by project owners). */
    memberLookup: BucketSpec;
  };
  /**
   * Who may sign up (SR-21, LINORA_SIGNUP): 'open' = anyone; 'invite' = only addresses matching `signupAllowlist`
   * (until invitations exist, wave 4). Default: open in development/test, invite in production.
   */
  signup: 'open' | 'invite';
  /** LINORA_SIGNUP_ALLOWLIST: exact addresses and "@domain" suffixes, lower-case. */
  signupAllowlist: readonly string[];
  /** Where buckets are shared across replicas (ADR 0306): 'pg' (api_rate_buckets) or 'local' (single replica). */
  rateStore: 'pg' | 'local';
  /** How often a replica syncs its buckets (LINORA_API_RATE_SYNC_MS). */
  rateSyncMs: number;
  /** nodes/search requests in flight at once per user and per IP on this replica (SR-01). */
  searchInflight: { user: number; ip: number };
  /** Concurrent argon2id computations (64 MiB each); the rest wait in a bounded queue. */
  argon2Concurrency: number;
  argon2Queue: number;
  /** Process-wide cap on request bodies buffered at once (bigger requests wait for none: they get 503). */
  bodyBudgetBytes: number;
  /** Membership / session / PAT cache TTL and size. Invalidated early by linora_auth notifications. */
  cacheTtlMs: number;
  cacheMax: number;
  /** Validate every JSON response against its route schema (tests/dev: catches DTO drift). */
  validateResponses: boolean;
}

function list(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

const ORIGIN_RE = /^https?:\/\/[^/\s?#@\\]+$/i;

/**
 * Comma-separated origins (`scheme://host[:port]`, http or https only), normalised the way a browser serialises
 * its Origin header: lower-case, default port dropped. Duplicates are dropped; bad entries are reported.
 */
export function parseOrigins(raw: string, name: string, problem: (msg: string) => void): string[] {
  const out: string[] = [];
  for (const o of list(raw)) {
    const u = ORIGIN_RE.test(o) ? URL.parse(o) : null;
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.pathname !== '/' || u.search || u.hash) {
      problem(`${name}: "${o}" must be scheme://host[:port]`);
      continue;
    }
    if (!out.includes(u.origin)) out.push(u.origin);
  }
  return out;
}

/** The socket origin of a page origin: http -> ws, https -> wss (same host and port). */
export function wsOrigin(origin: string): string {
  return origin.replace(/^http/, 'ws');
}

/** The host[:port] of an origin, as a browser sends it in Host. */
export function originHost(origin: string): string {
  return origin.slice(origin.indexOf('//') + 2);
}

/** Loopback origins (localhost, *.localhost, 127/8, [::1]) are secure contexts even over plain HTTP. */
export function isLoopbackOrigin(origin: string): boolean {
  const host = originHost(origin).replace(/:\d+$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** The realtime base for a token request: the caller's own origin when LINORA_REALTIME_SAME_ORIGIN maps it, else LINORA_REALTIME_URL. */
export function realtimeBaseFor(cfg: Pick<ApiConfig, 'realtimeUrl' | 'realtimeUrlByOrigin'>, origin: string | undefined): string {
  return (origin !== undefined && cfg.realtimeUrlByOrigin.get(origin)) || cfg.realtimeUrl;
}

function trustedProxies(r: EnvReader, env: Env): BlockList | null {
  if ((env.LINORA_TRUST_PROXY ?? '').trim()) r.problem('LINORA_TRUST_PROXY (hop count) was replaced by LINORA_TRUSTED_PROXIES (IPs/CIDRs of the proxies in front of the API)');
  try {
    return parseTrustedProxies(env.LINORA_TRUSTED_PROXIES);
  } catch (err) {
    r.problem((err as Error).message);
    return null;
  }
}

export function loadApiConfig(env: Env = process.env): ApiConfig {
  // SR-07: the API mints user realtime tokens and doc-worker service tokens, nothing else.
  const server = loadServerConfig(env, { tokenPurposes: ['rt', 'svc:api'] });
  const r = envReader(env);
  const prod = server.nodeEnv === 'production';
  const bucket = (name: string, perSec: number, burst: number): BucketSpec => ({
    perSec: r.int(`${name}_PER_SEC`, perSec, { min: 1, max: 1_000_000 }),
    burst: r.int(`${name}_BURST`, burst, { min: 1, max: 1_000_000 }),
  });
  const realtimeUrl = trimTrailingSlashes(r.str('LINORA_REALTIME_URL', 'ws://localhost:8788'));
  const problem = (msg: string) => r.problem(msg);
  const origins = parseOrigins(r.str('LINORA_ALLOWED_ORIGINS', prod ? '' : 'http://localhost:5173'), 'LINORA_ALLOWED_ORIGINS', problem);
  // ADR 0905: only plain-HTTP, non-loopback origins that are also allowed browser origins may get non-Secure cookies.
  const insecureCookieHosts = new Set<string>();
  for (const o of parseOrigins(r.str('LINORA_COOKIE_INSECURE_ORIGINS', ''), 'LINORA_COOKIE_INSECURE_ORIGINS', problem)) {
    if (!o.startsWith('http://')) r.problem(`LINORA_COOKIE_INSECURE_ORIGINS: "${o}" is https and keeps Secure cookies; list plain-HTTP origins only`);
    else if (isLoopbackOrigin(o)) r.problem(`LINORA_COOKIE_INSECURE_ORIGINS: "${o}" is loopback, a secure context that keeps Secure cookies`);
    else if (!origins.includes(o)) r.problem(`LINORA_COOKIE_INSECURE_ORIGINS: "${o}" must also be in LINORA_ALLOWED_ORIGINS`);
    else insecureCookieHosts.add(originHost(o));
  }
  const realtimeSameOrigin = r.bool('LINORA_REALTIME_SAME_ORIGIN', false);
  const realtimeUrlByOrigin = new Map<string, string>(realtimeSameOrigin ? origins.map((o) => [o, wsOrigin(o)]) : []);
  const docworkerUrls = list(r.str('LINORA_DOCWORKER_URLS', '')).map(trimTrailingSlashes);
  for (const u of docworkerUrls) if (!/^https?:\/\//.test(u)) r.problem(`LINORA_DOCWORKER_URLS: "${u}" must start with http(s)://`);
  const docworkerLargeUrls = list(r.str('LINORA_DOCWORKER_LARGE_URLS', '')).map(trimTrailingSlashes);
  for (const u of docworkerLargeUrls) if (!/^https?:\/\//.test(u)) r.problem(`LINORA_DOCWORKER_LARGE_URLS: "${u}" must start with http(s)://`);
  if (docworkerLargeUrls.length && !docworkerUrls.length) r.problem('LINORA_DOCWORKER_LARGE_URLS needs LINORA_DOCWORKER_URLS (the regular pool)');
  if (!/^wss?:\/\//.test(realtimeUrl)) r.problem('LINORA_REALTIME_URL must start with ws:// or wss://');
  const cfg: Omit<ApiConfig, 'tokenKeys'> = {
    server,
    host: r.str('LINORA_API_HOST', prod ? '0.0.0.0' : '127.0.0.1'),
    port: r.int('LINORA_API_PORT', 8787, { min: 0, max: 65535 }),
    allowedOrigins: new Set(origins),
    cookieSecure: r.bool('LINORA_COOKIE_SECURE', prod),
    insecureCookieHosts,
    realtimeUrl,
    realtimeUrlByOrigin,
    realtimeInternalUrl: trimTrailingSlashes(r.str('LINORA_REALTIME_INTERNAL_URL', realtimeUrl)),
    docworkerUrls,
    docworkerLargeUrls,
    // default: half the regular workers' default cap (2 GiB), so one page never fills a regular worker
    largePageBytes: r.int('LINORA_DOCWORKER_LARGE_PAGE_BYTES', 1024 * 1024 * 1024, { min: 16 * 1024 * 1024 }),
    trustedProxies: trustedProxies(r, env),
    dbPoolMax: r.int('LINORA_API_DB_POOL', 16, { min: 1, max: 200 }),
    rate: {
      ip: bucket('LINORA_API_RATE_IP', 100, 200),
      user: bucket('LINORA_API_RATE_USER', 50, 100),
      token: bucket('LINORA_API_RATE_TOKEN', 50, 100),
      authIp: { perSec: 1 / 6, burst: r.int('LINORA_API_AUTH_BURST', 10, { min: 1, max: 10_000 }) },
      loginFail: { perSec: 1 / 60, burst: 10 },
      loginFailEmail: { perSec: 100 / 3600, burst: 100 },
      search: bucket('LINORA_API_RATE_SEARCH', 5, 20),
      memberLookup: bucket('LINORA_API_RATE_MEMBER_LOOKUP', 1, 30),
    },
    signup: r.oneOf<'open' | 'invite'>('LINORA_SIGNUP', ['open', 'invite'], prod ? 'invite' : 'open'),
    signupAllowlist: list(r.str('LINORA_SIGNUP_ALLOWLIST', '')).map((x) => x.toLowerCase()),
    rateStore: r.oneOf<'pg' | 'local'>('LINORA_API_RATE_STORE', ['pg', 'local'], 'pg'),
    rateSyncMs: r.int('LINORA_API_RATE_SYNC_MS', 250, { min: 10, max: 10_000 }),
    searchInflight: {
      user: r.int('LINORA_API_SEARCH_USER_INFLIGHT', 1, { min: 1, max: 1000 }),
      ip: r.int('LINORA_API_SEARCH_IP_INFLIGHT', 4, { min: 1, max: 10_000 }),
    },
    argon2Concurrency: r.int('LINORA_ARGON2_CONCURRENCY', 2, { min: 1, max: 64 }),
    argon2Queue: r.int('LINORA_ARGON2_QUEUE', 256, { min: 0, max: 100_000 }),
    bodyBudgetBytes: r.int('LINORA_API_BODY_BUDGET', 64 * 1024 * 1024, { min: 1024 * 1024 }),
    cacheTtlMs: r.int('LINORA_API_CACHE_TTL_MS', 30_000, { min: 0, max: 600_000 }),
    cacheMax: r.int('LINORA_API_CACHE_MAX', 50_000, { min: 0, max: 10_000_000 }),
    validateResponses: r.bool('LINORA_API_VALIDATE_RESPONSES', server.nodeEnv === 'test'),
  };
  r.done();
  // loadServerConfig requires LINORA_TOKEN_KEYS by default, so the keyring is present here.
  return { ...cfg, tokenKeys: server.tokenKeys as TokenKeyring };
}
