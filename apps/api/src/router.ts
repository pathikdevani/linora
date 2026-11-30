// Route table -> compiled matcher, and the per-request pipeline every route goes through, in order:
// CORS/preflight -> match -> IP rate limit -> authenticate -> session-only check -> CSRF -> user/PAT rate
// limit -> PAT scope -> tenant + role (from :projectId / :fileId) -> body/query limits + schema -> handler.
// Every rule a route needs comes from its RouteDef in shared/src/api.ts; nothing is configured per route
// here except body limits and the session-only set.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { API, MAX_MESSAGE_BYTES, validate, type ApiRoute, type RouteDef, type TSchema } from '@linorahq/shared';
import { ipBucketKey, type Histogram } from '@linorahq/server-common';
import { authorize, STREAMED, type App, type Ctx, type Handler } from './context.ts';
import { HttpError, UUID_RE, clientIp, coerceQuery, fail, getCookie, isMediaType, readBody, sessionCookies } from './http.ts';
import { authHandlers, CSRF_HEADER } from './routes/auth.ts';
import { tokenHandlers } from './routes/tokens.ts';
import { sessionHandlers } from './routes/sessions.ts';
import { projectHandlers } from './routes/projects.ts';
import { fileHandlers } from './routes/files.ts';
import { snapshotHandlers } from './content/snapshot.ts';
import { opsHandlers, OPS_BINARY_TYPE } from './content/ops.ts';
import { queryHandlers } from './queries/routes.ts';
import type { Principal } from './auth/credentials.ts';

const HANDLERS: { [R in ApiRoute]: Handler<R> } = {
  ...authHandlers,
  ...tokenHandlers,
  ...sessionHandlers,
  ...projectHandlers,
  ...fileHandlers,
  ...snapshotHandlers,
  ...opsHandlers,
  ...queryHandlers,
};

/** Routes a PAT may not call: token and session management and logout need a browser session (no PAT can mint PATs or sign its owner out). */
export const SESSION_ONLY: ReadonlySet<ApiRoute> = new Set<ApiRoute>(['logout', 'listTokens', 'createToken', 'revokeToken', 'listSessions', 'revokeSession', 'revokeOtherSessions']);

const DEFAULT_BODY_LIMIT = 16 * 1024;
/** Max JSON body per route (bytes). Binary op batches: MAX_MESSAGE_BYTES. */
export const BODY_LIMITS: Partial<Record<ApiRoute, number>> = {
  signup: 4 * 1024,
  login: 4 * 1024,
  getNodes: 512 * 1024,
  applyOps: 2 * MAX_MESSAGE_BYTES,
};
/** Bodies sent to routes that take none are tolerated up to this size and ignored (e.g. "{}"). */
const IGNORED_BODY_LIMIT = 1024;

interface Compiled {
  name: ApiRoute;
  def: RouteDef;
  segs: string[];
  /** Index of each `:param` segment. */
  paramAt: number[];
  paramNames: string[];
  handler: Handler<ApiRoute>;
  bodyLimit: number;
  histogram: Histogram | null;
}

/** method -> segment count -> routes (a handful per bucket; static segments compared first). */
export type RouteTable = Map<string, Compiled[][]>;

export function compileRoutes(app?: App): RouteTable {
  const table: RouteTable = new Map();
  for (const name of Object.keys(API) as ApiRoute[]) {
    const def = API[name] as RouteDef;
    const segs = def.path.split('/').slice(1);
    const paramAt: number[] = [];
    const paramNames: string[] = [];
    segs.forEach((s, i) => {
      if (s.startsWith(':')) {
        paramAt.push(i);
        paramNames.push(s.slice(1));
      }
    });
    const c: Compiled = {
      name,
      def,
      segs,
      paramAt,
      paramNames,
      handler: HANDLERS[name] as Handler<ApiRoute>,
      bodyLimit: BODY_LIMITS[name] ?? DEFAULT_BODY_LIMIT,
      histogram: app ? app.metrics.histogram('linora_api_request_ms', 'Request latency by route (ms).', undefined, { route: name }) : null,
    };
    let byLen = table.get(def.method);
    if (!byLen) table.set(def.method, (byLen = []));
    (byLen[segs.length] ??= []).push(c);
  }
  return table;
}

export function matchRoute(table: RouteTable, method: string, path: string): { route: Compiled; params: Record<string, string> } | null {
  const byLen = table.get(method);
  if (!byLen) return null;
  const segs = path.split('/');
  // path starts with '/': segs[0] === ''
  const n = segs.length - 1;
  const candidates = byLen[n];
  if (!candidates) return null;
  outer: for (const c of candidates) {
    for (let i = 0; i < n; i++) {
      const want = c.segs[i];
      if (want.charCodeAt(0) !== 58 /* : */ && want !== segs[i + 1]) continue outer;
    }
    const params: Record<string, string> = {};
    for (let k = 0; k < c.paramAt.length; k++) {
      const v = segs[c.paramAt[k] + 1];
      // Every path param is a UUID; anything else cannot name a resource.
      if (!UUID_RE.test(v)) return { route: c, params: { __invalid: v } };
      params[c.paramNames[k]] = v.toLowerCase();
    }
    return { route: c, params };
  }
  return null;
}

// ---------------------------------------------------------------- format checks

const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * `validate()` (shared) checks structure; this adds the `format`s we rely on for safety: uuid (before any
 * value reaches a ::uuid parameter) and email. Returns "path: message" or null.
 */
export function checkFormats(schema: TSchema, value: unknown, path = '$'): string | null {
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s.anyOf)) {
    for (const sub of s.anyOf as TSchema[]) if (validate(sub, value, path) === null) return checkFormats(sub, value, path);
    return null;
  }
  if (typeof value === 'string') {
    if (s.format === 'uuid' && !UUID_RE.test(value)) return `${path}: must be a UUID`;
    if (s.format === 'email' && !EMAIL_FORMAT_RE.test(value)) return `${path}: must be an email address`;
    return null;
  }
  if (Array.isArray(value) && s.type === 'array') {
    for (let i = 0; i < value.length; i++) {
      const e = checkFormats(s.items as TSchema, value[i], `${path}[${i}]`);
      if (e) return e;
    }
    return null;
  }
  if (value && typeof value === 'object' && s.type === 'object' && s.properties) {
    const props = s.properties as Record<string, TSchema>;
    for (const k of Object.keys(props)) {
      const v = (value as Record<string, unknown>)[k];
      if (v === undefined) continue;
      const e = checkFormats(props[k], v, `${path}.${k}`);
      if (e) return e;
    }
  }
  return null;
}

function schemaError(msg: string): HttpError {
  const i = msg.indexOf(': ');
  return fail.badRequest(msg, i > 0 ? { [msg.slice(0, i)]: msg.slice(i + 2) } : undefined);
}

function parse(schema: TSchema, value: unknown): void {
  const e = validate(schema, value) ?? checkFormats(schema, value);
  if (e) throw schemaError(e);
}

// ---------------------------------------------------------------- CSRF

/** Origin is allowed when listed in LINORA_ALLOWED_ORIGINS or same-origin with the request's Host. */
export function originAllowed(app: App, req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return false;
  if (app.cfg.allowedOrigins.has(origin)) return true;
  const host = req.headers.host;
  const sep = origin.indexOf('//');
  return !!host && sep > 0 && origin.slice(sep + 2) === host;
}

function checkCsrf(app: App, req: IncomingMessage, p: Principal): void {
  if (!originAllowed(app, req)) throw fail.forbidden('cross-origin request refused (Origin)');
  const header = req.headers[CSRF_HEADER];
  if (typeof header !== 'string' || header.length !== 43) throw fail.forbidden('missing or invalid X-CSRF-Token');
  const given = Buffer.from(header, 'base64url');
  if (given.length !== p.csrf!.length || !timingSafeEqual(given, p.csrf!)) throw fail.forbidden('missing or invalid X-CSRF-Token');
}

// ---------------------------------------------------------------- authentication

async function authenticate(app: App, req: IncomingMessage, now: number): Promise<Principal | null> {
  const auth = req.headers.authorization;
  if (auth !== undefined) {
    // An Authorization header always wins over cookies (no ambient credential mixing).
    if (!auth.startsWith('Bearer ')) return null;
    return app.creds.patPrincipal(auth.slice(7).trim(), now);
  }
  const token = getCookie(req.headers.cookie, sessionCookies(app.cfg, req.headers.host).session);
  return token ? app.creds.sessionPrincipal(token, now) : null;
}

// ---------------------------------------------------------------- pipeline

export async function runRoute(app: App, ctx: Ctx, route: Compiled): Promise<unknown> {
  const { req } = ctx;
  const def = route.def;
  const now = ctx.now;
  const mutating = def.method !== 'GET';

  if (def.auth === 'user') {
    const p = await authenticate(app, req, now);
    if (!p) throw fail.unauthorized();
    ctx.principal = p;
    if (p.kind === 'pat') {
      if (SESSION_ONLY.has(route.name)) throw fail.forbidden('this route needs a browser session, not a personal access token');
      const wait = app.limits.token.take(p.sid, now);
      if (wait > 0) throw fail.rateLimited(wait);
      if (def.scope && !p.scopes!.includes(def.scope)) throw fail.forbidden(`token lacks the ${def.scope} scope`);
    } else if (mutating) checkCsrf(app, req, p);
    // Per user across all of their sessions and tokens (many PATs do not multiply the budget).
    const wait = app.limits.user.take(p.user.id, now);
    if (wait > 0) throw fail.rateLimited(wait);
    if (ctx.params.__invalid !== undefined) throw fail.notFound();
    if (def.role) {
      const g = await authorize(app, p, { projectId: ctx.params.projectId, fileId: ctx.params.fileId }, def.role, now);
      ctx.projectId = g.projectId;
      ctx.role = g.role;
    }
  } else {
    // Public routes (signup/login): a browser must send them from an allowed origin (login CSRF).
    if (req.headers.origin !== undefined && !originAllowed(app, req)) throw fail.forbidden('cross-origin request refused (Origin)');
    if (ctx.params.__invalid !== undefined) throw fail.notFound();
  }

  // Body
  if (def.body) {
    const binaryOps = route.name === 'applyOps' && isMediaType(req.headers['content-type'], OPS_BINARY_TYPE);
    if (!binaryOps && !isMediaType(req.headers['content-type'], 'application/json')) throw fail.badRequest('Content-Type must be application/json');
    const raw = await readBody(req, binaryOps ? MAX_MESSAGE_BYTES : route.bodyLimit, app.bodyBudget);
    ctx.raw = raw;
    if (!binaryOps) {
      if (!raw.length) throw fail.badRequest('a JSON body is required');
      let v: unknown;
      try {
        v = JSON.parse(raw.toString('utf8'));
      } catch {
        throw fail.badRequest('body is not valid JSON');
      }
      parse(def.body, v);
      ctx.body = v as never;
    }
  } else if (mutating) {
    const raw = await readBody(req, IGNORED_BODY_LIMIT, app.bodyBudget);
    if (raw.length && !isMediaType(req.headers['content-type'], 'application/json')) throw fail.badRequest('this route takes no body');
  }

  // Query
  if (def.query) {
    const q = coerceQuery(def.query, ctx.queryString);
    parse(def.query, q);
    ctx.query = q as never;
  } else if (ctx.queryString) {
    throw fail.badRequest('this route takes no query parameters');
  }

  const out = await route.handler(ctx as Ctx<ApiRoute>);
  if (out === STREAMED) return STREAMED;
  if (app.cfg.validateResponses && def.response !== null && def.response !== 'binary' && !ctx.res.headersSent) {
    const e = validate(def.response, out);
    if (e) throw new Error(`response of ${route.name} violates its schema: ${e}`);
  }
  return out;
}

export function newCtx(app: App, req: IncomingMessage, res: ServerResponse, route: Compiled, params: Record<string, string>, queryString: string, now: number): Ctx {
  const ip = clientIp(req, app.cfg.trustedProxies);
  return {
    app,
    req,
    res,
    route: route.name,
    params,
    principal: null,
    projectId: null,
    role: null,
    body: undefined as never,
    query: undefined as never,
    raw: null,
    ip,
    ipKey: ipBucketKey(ip),
    now,
    headers: {},
    queryString,
  };
}
