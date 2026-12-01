// HTTP primitives for the API service: typed errors (ApiError bodies), cookie parsing, bounded body
// reading, query-string coercion. No framework; everything here is allocation-light.

import type { BlockList } from 'node:net';
import { forwardedChain, resolveClientIp } from '@linorahq/server-common';
import type { IncomingMessage } from 'node:http';
import type { ApiErrorCode, TSchema } from '@linorahq/shared';

export class HttpError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly fields?: Record<string, string>;
  readonly headers?: Record<string, string>;
  constructor(status: number, code: ApiErrorCode, message: string, fields?: Record<string, string>, headers?: Record<string, string>) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.headers = headers;
  }
}

export const fail = {
  badRequest: (message: string, fields?: Record<string, string>) => new HttpError(400, 'bad_request', message, fields),
  unauthorized: (message = 'authentication required') => new HttpError(401, 'unauthorized', message),
  invalidCredentials: () => new HttpError(401, 'invalid_credentials', 'invalid email or password'),
  forbidden: (message = 'forbidden') => new HttpError(403, 'forbidden', message),
  notFound: (message = 'not found') => new HttpError(404, 'not_found', message),
  conflict: (message: string) => new HttpError(409, 'conflict', message),
  emailTaken: () => new HttpError(409, 'email_taken', 'an account with this email already exists'),
  tooLarge: (message: string) => new HttpError(413, 'too_large', message),
  rateLimited: (retryAfterS: number) => new HttpError(429, 'rate_limited', 'too many requests', undefined, { 'retry-after': String(Math.max(1, Math.ceil(retryAfterS))) }),
  unavailable: (message: string, retryAfterS = 1) => new HttpError(503, 'unavailable', message, undefined, { 'retry-after': String(Math.max(1, Math.ceil(retryAfterS))) }),
};

// ---------------------------------------------------------------- cookies

/** Value of one cookie from a Cookie header, or undefined. Does not allocate a map. */
export function getCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  let i = 0;
  while (i < header.length) {
    while (header.charCodeAt(i) === 32) i++;
    const eq = header.indexOf('=', i);
    if (eq < 0) return undefined;
    let end = header.indexOf(';', eq);
    if (end < 0) end = header.length;
    if (eq - i === name.length && header.startsWith(name, i)) {
      let v = header.slice(eq + 1, end).trim();
      if (v.length >= 2 && v.charCodeAt(0) === 34 && v.charCodeAt(v.length - 1) === 34) v = v.slice(1, -1);
      return v;
    }
    i = end + 1;
  }
  return undefined;
}

export interface CookieOptions {
  maxAgeS: number;
  httpOnly: boolean;
  secure: boolean;
}

/** Cookie values we set are base64url (no escaping needed). SameSite=Lax, Path=/ always. */
export function serializeCookie(name: string, value: string, o: CookieOptions): string {
  return `${name}=${value}; Path=/; Max-Age=${o.maxAgeS}; SameSite=Lax${o.httpOnly ? '; HttpOnly' : ''}${o.secure ? '; Secure' : ''}`;
}

/** The session and CSRF cookie names of a request, and whether they carry Secure. */
export interface SessionCookies {
  session: string;
  csrf: string;
  secure: boolean;
}

const SECURE_COOKIES: SessionCookies = Object.freeze({ session: '__Host-linora_session', csrf: '__Host-linora_csrf', secure: true });
const PLAIN_COOKIES: SessionCookies = Object.freeze({ session: 'linora_session', csrf: 'linora_csrf', secure: false });

/**
 * Cookies for a request with this Host header. With cookieSecure (production): "__Host-" + Secure, except on a
 * plain-HTTP LAN host listed in LINORA_COOKIE_INSECURE_ORIGINS (ADR 0905), where browsers would drop a Secure cookie.
 * The choice only picks between two fixed variants, and cookie jars are per host, so a forged Host changes
 * nothing for any other origin: 127.0.0.1 and localhost never accept the unprefixed cookie in production.
 */
export function sessionCookies(cfg: { cookieSecure: boolean; insecureCookieHosts: ReadonlySet<string> }, host: string | undefined): SessionCookies {
  if (!cfg.cookieSecure) return PLAIN_COOKIES;
  if (host !== undefined && cfg.insecureCookieHosts.size > 0 && cfg.insecureCookieHosts.has(host.toLowerCase())) return PLAIN_COOKIES;
  return SECURE_COOKIES;
}

// ---------------------------------------------------------------- bodies

/**
 * Process-wide budget of buffered request-body bytes. Large bodies (ops batches, node id lists) reserve
 * their declared size up front; when the budget is exhausted the request gets 503 instead of growing RSS.
 */
export class ByteBudget {
  private used = 0;
  readonly capacity: number;
  constructor(capacity: number) {
    this.capacity = capacity;
  }
  tryTake(n: number): boolean {
    if (this.used + n > this.capacity) return false;
    this.used += n;
    return true;
  }
  give(n: number): void {
    this.used -= n;
  }
  get inUse(): number {
    return this.used;
  }
}

const SMALL_BODY = 64 * 1024;

/**
 * Reads the whole body up to `limit` bytes. Rejects early on Content-Length, and while streaming for
 * chunked bodies, with 413 (the socket is drained/destroyed by the caller's error path).
 */
export async function readBody(req: IncomingMessage, limit: number, budget: ByteBudget): Promise<Buffer> {
  const declared = req.headers['content-length'];
  let expect = -1;
  if (declared !== undefined) {
    expect = Number(declared);
    if (!Number.isSafeInteger(expect) || expect < 0) throw fail.badRequest('bad Content-Length');
    if (expect > limit) throw fail.tooLarge(`body exceeds ${limit} bytes`);
    if (expect === 0) return Buffer.alloc(0);
  }
  const reserve = expect >= 0 ? expect : limit;
  const reserved = reserve > SMALL_BODY;
  if (reserved && !budget.tryTake(reserve)) throw fail.unavailable('server busy, retry shortly');
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > limit) throw fail.tooLarge(`body exceeds ${limit} bytes`);
      chunks.push(chunk);
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  } finally {
    if (reserved) budget.give(reserve);
  }
}

/** True when the Content-Type's media type equals `type` (parameters such as charset are ignored). */
export function isMediaType(header: string | undefined, type: string): boolean {
  if (!header) return false;
  const semi = header.indexOf(';');
  const mt = (semi < 0 ? header : header.slice(0, semi)).trim().toLowerCase();
  return mt === type;
}

// ---------------------------------------------------------------- query strings

/**
 * Turns a query string into an object typed by the route's query schema: integer/number props become
 * numbers (left as strings when not numeric, so validation reports them), booleans parse "true"/"false".
 * Unknown keys stay strings and are rejected by validation (additionalProperties: false).
 * The object is built from entries, so every key becomes an own data property: `__proto__` or `constructor`
 * from the client never reaches a setter or the prototype, and validation sees (and rejects) it like any
 * other unknown key.
 */
export function coerceQuery(schema: TSchema, qs: string): Record<string, unknown> {
  if (!qs) return {};
  const props = ((schema as { properties?: Record<string, { type?: string }> }).properties ?? {}) as Record<string, { type?: string }>;
  const entries: [string, unknown][] = [];
  for (const [k, raw] of new URLSearchParams(qs)) {
    const t = Object.hasOwn(props, k) ? props[k].type : undefined;
    if ((t === 'integer' || t === 'number') && raw.trim() !== '' && Number.isFinite(Number(raw))) entries.push([k, Number(raw)]);
    else if (t === 'boolean' && (raw === 'true' || raw === 'false')) entries.push([k, raw === 'true']);
    else entries.push([k, raw]);
  }
  return Object.fromEntries(entries);
}

/**
 * Client IP (SR-06): the socket address, unless that peer is a trusted proxy (LINORA_TRUSTED_PROXIES): then the
 * right-most untrusted X-Forwarded-For hop. Spoofed headers from untrusted peers are ignored.
 */
export function clientIp(req: IncomingMessage, trusted: BlockList | null): string {
  return resolveClientIp(req.socket.remoteAddress, trusted ? forwardedChain(req.headers['x-forwarded-for']) : [], trusted);
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
