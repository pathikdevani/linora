// Shared types for the API service: the per-process App (dependencies), the per-request Ctx handed to
// route handlers, and the tenant-isolation check every project/file-scoped operation goes through.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { roleAtLeast, type API, type ApiBody, type ApiQuery, type ApiResponse, type ApiRoute, type Role } from '@linorahq/shared';
import type { BlobStore, Logger, MetricsRegistry, Sql } from '@linorahq/server-common';
import type { ApiConfig } from './config.ts';
import type { Access } from './access.ts';
import type { Credentials, Principal } from './auth/credentials.ts';
import type { PasswordHasher } from './auth/password.ts';
import type { LoginFailures } from './audit.ts';
import type { ByteBudget } from './http.ts';
import { fail } from './http.ts';
import type { InflightGate, RateLimiter, RateSync } from './ratelimit.ts';
import type { RealtimeLink } from './content/realtime-link.ts';
import type { DocWorkerClient } from './queries/docworker.ts';

export interface EmptySnapshot {
  /** Canonical uncompressed bytes (content hash input). */
  raw: Uint8Array;
  gz: Buffer;
  structGz: Buffer;
  hash: Buffer;
}

export interface App {
  cfg: ApiConfig;
  sql: Sql;
  log: Logger;
  metrics: MetricsRegistry;
  creds: Credentials;
  access: Access;
  hasher: PasswordHasher;
  limits: { ip: RateLimiter; user: RateLimiter; token: RateLimiter; authIp: RateLimiter; loginFail: RateLimiter; loginFailEmail: RateLimiter; search: RateLimiter; memberLookup: RateLimiter };
  /** Global bucket sync (ADR 0306); null with LINORA_API_RATE_STORE=local. */
  rateSync: RateSync | null;
  /** In-flight caps for expensive doc-worker queries (SR-01). */
  searchGate: InflightGate;
  loginFailures: LoginFailures;
  bodyBudget: ByteBudget;
  realtime: RealtimeLink;
  /** null until the doc-worker tier is deployed (LINORA_DOCWORKER_URLS): query routes answer 503. */
  docworkers: DocWorkerClient | null;
  emptySnapshot: EmptySnapshot;
  /** Snapshot blobs: local directory or S3-compatible bucket (LINORA_BLOB_STORE, ADR 0308). */
  blobs: BlobStore;
}

export interface Ctx<R extends ApiRoute = ApiRoute> {
  app: App;
  req: IncomingMessage;
  res: ServerResponse;
  route: R;
  params: Record<string, string>;
  /** Present on every `auth: 'user'` route. */
  principal: Principal | null;
  /** Resolved from :projectId / :fileId for routes that declare a role. */
  projectId: string | null;
  role: Role | null;
  body: ApiBody<R>;
  query: ApiQuery<R>;
  /** Raw query string (without '?'). */
  queryString: string;
  /** Raw request body (binary op batches, doc-worker forwarding). */
  raw: Buffer | null;
  ip: string;
  /** Rate-limit key of the client address: IPv4 as is, IPv6 by /64 (SR-10). */
  ipKey: string;
  now: number;
  /** Extra response headers (cookies, CSRF token); merged into the response by the server. */
  headers: Record<string, string | string[]>;
}

/** Returned by handlers that wrote the response themselves (streamed/proxied bodies). */
export const STREAMED: unique symbol = Symbol('streamed');
type ResponseOf<R extends ApiRoute> = ((typeof API)[R]['response'] extends 'binary' ? void : ApiResponse<R>) | typeof STREAMED;
export type Handler<R extends ApiRoute> = (ctx: Ctx<R>) => Promise<ResponseOf<R>>;
export type Handlers<K extends ApiRoute> = { [R in K]: Handler<R> };

export function principalOf(ctx: Ctx): Principal {
  if (!ctx.principal) throw fail.unauthorized();
  return ctx.principal;
}

/** projectId/role of a route that declares a role (set by the router before the handler runs). */
export function grantOf(ctx: Ctx): { projectId: string; role: Role } {
  if (!ctx.projectId || !ctx.role) throw new Error(`route ${ctx.route} has no resolved project access`);
  return { projectId: ctx.projectId, role: ctx.role };
}

/**
 * Tenant isolation: role from the caller's membership of the project (directly or through the file).
 * Not a member, a deleted project/file, or a PAT whose allow-list excludes the project all look the same
 * to the caller: 404. A member below `minRole` gets 403.
 */
export async function authorize(app: App, p: Principal, target: { projectId?: string; fileId?: string }, minRole: Role | undefined, now: number): Promise<{ projectId: string; role: Role }> {
  let projectId = target.projectId ?? null;
  if (!projectId && target.fileId) projectId = await app.access.fileProject(target.fileId, now);
  if (!projectId) throw fail.notFound();
  if (p.projectIds.length && !p.projectIds.includes(projectId)) throw fail.notFound();
  const role = await app.access.projectRole(p.user.id, projectId, now);
  if (!role) throw fail.notFound();
  if (minRole && !roleAtLeast(role, minRole)) throw fail.forbidden(`requires the ${minRole} role`);
  return { projectId, role };
}
