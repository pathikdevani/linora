// The public, versioned HTTP API (/v1). Single source of truth: route table + JSON Schemas below.
// - The API service builds its request validation from these schemas.
// - tools/gen-openapi.mjs emits docs/api/openapi.json (OpenAPI 3.1) from this file; CI fails if it is stale.
// - TS request/response types are derived with Static<>, so clients and server cannot drift.
// The realtime half of the API (ops + presence over WebSocket) is messages.ts + codec.ts.
// ADR 0022. Every route enforces auth, PAT scope and project role (ADR 0011, 0023).

import { S, type Static, type TSchema } from './schema.ts';
import { CREATABLE_TYPES } from './node-kinds.ts';
import { MAX_OPS_PER_BATCH } from './limits.ts';

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

// ---------------------------------------------------------------- common schemas

const Uuid = S.string({ format: 'uuid' });
const Iso = S.string({ format: 'date-time' });
/** Node id "client:counter". */
export const NodeIdStr = S.string({ pattern: '^\\d{1,8}:\\d{1,9}$', description: 'Node id "client:counter", e.g. "3:1042".' });
const RoleS = S.enum(['owner', 'editor', 'viewer']);
const ScopeS = S.enum(['files:read', 'files:write', 'projects:admin']);
const Name = S.string({ minLength: 1, maxLength: 200 });
const Seq = S.integer({ minimum: 0, description: 'Page sequence number.' });
const Bounds = S.array(S.number(), { minItems: 4, maxItems: 4, description: '[x, y, w, h], page space.' });
const Cursor = S.string({ maxLength: 512, description: 'Opaque paging cursor.' });
const MinSeq = S.integer({ minimum: 0, description: 'Read-your-writes: wait (<= 2 s) until the doc worker has applied this seq, else 503 + Retry-After.' });

/** Fields selectable in node queries (default DEFAULT_FIELDS). `bounds` is page space; `key` is the sibling order key. */
export const NODE_FIELDS = [
  'id', 'type', 'name', 'parent', 'key', 'bounds', 'x', 'y', 'width', 'height', 'rotation',
  'fill', 'stroke', 'strokeWidth', 'cornerRadius', 'opacity', 'visible', 'locked', 'clipContent',
  'text', 'fontSize', 'fontWeight', 'textAlign', 'lineHeight', 'textSizing', 'points', 'childCount',
] as const;
export type NodeField = (typeof NODE_FIELDS)[number];
export const DEFAULT_FIELDS: readonly NodeField[] = ['id', 'type', 'name', 'bounds'];
const Fields = S.array(S.enum([...NODE_FIELDS, 'all']), { maxItems: 32 });

export const ApiError = S.object({
  error: S.enum(['bad_request', 'unauthorized', 'forbidden', 'not_found', 'conflict', 'email_taken', 'invalid_credentials', 'rate_limited', 'too_large', 'unavailable', 'internal']),
  message: S.string(),
  fields: S.optional(S.record(S.string())),
});
export type ApiError = Static<typeof ApiError>;
export type ApiErrorCode = ApiError['error'];

// ---------------------------------------------------------------- DTOs

export const UserDto = S.object({ id: Uuid, email: S.string(), name: S.string(), createdAt: Iso });
export type UserDto = Static<typeof UserDto>;

export const SignupReq = S.object({ email: S.string({ format: 'email', maxLength: 254 }), password: S.string({ minLength: 8, maxLength: 256 }), name: Name });
export const LoginReq = S.object({ email: S.string({ maxLength: 254 }), password: S.string({ maxLength: 256 }) });
export const MeRes = S.object({ user: UserDto });

export const TokenDto = S.object({
  id: Uuid,
  name: S.string(),
  scopes: S.array(ScopeS),
  projectIds: S.array(Uuid, { description: 'Empty = all of the user\'s projects.' }),
  createdAt: Iso,
  lastUsedAt: S.nullable(Iso),
  expiresAt: S.nullable(Iso),
});
export const CreateTokenReq = S.object({
  name: Name,
  scopes: S.array(ScopeS, { minItems: 1 }),
  projectIds: S.optional(S.array(Uuid, { maxItems: 100 })),
  expiresInDays: S.optional(S.integer({ minimum: 1, maximum: 365 })),
});
export const CreateTokenRes = S.object({ token: TokenDto, secret: S.string({ description: 'Shown once: "linora_pat_..." . Only its hash is stored.' }) });

export const SessionDto = S.object({
  id: Uuid,
  current: S.boolean({ description: 'The session making this request.' }),
  createdAt: Iso,
  lastSeenAt: S.string({ format: 'date-time', description: 'Updated at most once an hour.' }),
  expiresAt: Iso,
  userAgent: S.nullable(S.string()),
  ip: S.nullable(S.string({ description: 'Client address at sign-in.' })),
});
export const RevokeOtherSessionsRes = S.object({ revoked: S.integer({ minimum: 0 }) });

export const RealtimeTokenReq = S.object({ fileId: Uuid });
export const RealtimeTokenRes = S.object({ token: S.string(), expiresAt: Iso, url: S.string({ description: 'wss URL for this file (routes to the owning realtime instance).' }) });

export const ClientIdRes = S.object({ clientId: S.integer(), clientGrant: S.string({ description: 'Pass with HTTP op batches that CREATE nodes (ids must be "<clientId>:<n>").' }) });

export const ProjectDto = S.object({ id: Uuid, name: S.string(), role: RoleS, createdAt: Iso, updatedAt: Iso });
export type ProjectDto = Static<typeof ProjectDto>;
export const CreateProjectReq = S.object({ name: Name });
export const UpdateProjectReq = S.object({ name: S.optional(Name) });

export const MemberDto = S.object({ user: S.object({ id: Uuid, email: S.string(), name: S.string() }), role: RoleS, addedAt: Iso });
export const AddMemberReq = S.object({ email: S.string({ maxLength: 254 }), role: RoleS });
export const UpdateMemberReq = S.object({ role: RoleS });

export const AuditEntryDto = S.object({
  id: S.integer(),
  at: Iso,
  actor: S.nullable(Uuid),
  action: S.string({ description: 'e.g. member.add, member.role, member.remove, token.create, token.revoke, project.delete, file.delete' }),
  target: S.nullable(S.string()),
  detail: S.record(S.unknown()),
});

export const FileDto = S.object({ id: Uuid, projectId: Uuid, name: S.string(), createdAt: Iso, updatedAt: Iso, thumbnailUrl: S.nullable(S.string()) });
export type FileDto = Static<typeof FileDto>;
export const CreateFileReq = S.object({ name: Name });
export const UpdateFileReq = S.object({ name: S.optional(Name) });

export const PageDto = S.object({
  id: Uuid,
  fileId: Uuid,
  name: S.string(),
  sortKey: S.string(),
  seq: Seq,
  nodeCount: S.integer({ description: 'As of the last snapshot.' }),
});
export type PageDto = Static<typeof PageDto>;
export const FileDetailRes = S.object({ file: FileDto, role: RoleS, pages: S.array(PageDto) });
export const CreatePageReq = S.object({ name: Name, afterPageId: S.optional(Uuid) });
export const UpdatePageReq = S.object({ name: S.optional(Name), afterPageId: S.optional(S.nullable(Uuid)) });

// ---------------------------------------------------------------- ops (same pipeline as realtime)

/**
 * JSON op form for HTTP clients. Prop names and value types come from PROP_INFO (props.ts):
 * colors "#RRGGBB[AA]", rotation radians (clockwise), points flat [x0, y0, x1, y1, ...],
 * parent as {parent, key}. Converted to the binary form by the API service and sent through the
 * realtime pipeline; the binary body `application/vnd.linora.ops` (codec.ts op list) is also accepted.
 */
const JsonProps = S.record(S.unknown(), { maxProperties: 64 });
export const JsonCreateOp = S.object({ op: S.literal('create'), id: NodeIdStr, type: S.enum(CREATABLE_TYPES), parent: NodeIdStr, key: S.string({ minLength: 1, maxLength: 256 }), props: S.optional(JsonProps) });
export const JsonSetOp = S.object({ op: S.literal('set'), id: NodeIdStr, props: JsonProps });
export const JsonDeleteOp = S.object({ op: S.literal('delete'), ids: S.array(NodeIdStr, { minItems: 1, maxItems: 50_000 }) });
/** Bulk ops (ADR 0103). Same id-count limit as delete; ids are sorted and de-duplicated by the converter. */
const BulkIds = S.array(NodeIdStr, { minItems: 1, maxItems: 50_000 });
const GeometryValues = (what: string) => S.optional(S.array(S.number(), { minItems: 1, maxItems: 50_000, description: `${what}: one value per id, in ids order.` }));
/** Moves every listed node (with its subtree) by (dx, dy) in its parent's space. */
export const JsonTransformOp = S.object({ op: S.literal('transform'), ids: BulkIds, dx: S.number(), dy: S.number() });
/** Absolute geometry for many nodes; each present column has one value per id (x/y/w/h px, rotation radians). */
export const JsonSetGeometryOp = S.object({
  op: S.literal('setGeometry'),
  ids: BulkIds,
  x: GeometryValues('x'),
  y: GeometryValues('y'),
  w: GeometryValues('width'),
  h: GeometryValues('height'),
  rotation: GeometryValues('rotation (radians)'),
});
export const JsonOp = S.union(JsonCreateOp, S.union(JsonSetOp, S.union(JsonDeleteOp, S.union(JsonTransformOp, JsonSetGeometryOp))));
export type JsonOp = Static<typeof JsonOp>;

export const ApplyOpsReq = S.object({
  ops: S.array(JsonOp, { minItems: 1, maxItems: MAX_OPS_PER_BATCH }),
  clientGrant: S.optional(S.string({ description: 'Required when the batch CREATEs nodes (from POST .../client-ids).' })),
  clientSeq: S.optional(S.integer({ minimum: 1, description: 'Idempotency: resending the same (grant, clientSeq) returns the original result.' })),
});
export const Rejected = S.object({ index: S.integer(), reason: S.string(), hint: S.string() });
export const ApplyOpsRes = S.object({ seq: Seq, applied: S.integer(), rejected: S.array(Rejected) });

// ---------------------------------------------------------------- queries (served by doc workers)

export const NodeTableRes = S.object({
  pageId: Uuid,
  seq: Seq,
  columns: S.array(S.string()),
  rows: S.array(S.array(S.unknown())),
  total: S.integer(),
  truncated: S.boolean(),
  nextCursor: S.nullable(Cursor),
});
export type NodeTableRes = Static<typeof NodeTableRes>;

export const SummaryQuery = S.object({ topLevelLimit: S.optional(S.integer({ minimum: 1, maximum: 500 })), minSeq: S.optional(MinSeq) });
export const SummaryRes = S.object({
  pageId: Uuid,
  seq: Seq,
  nodeCount: S.integer(),
  bounds: S.nullable(Bounds),
  countsByType: S.record(S.integer()),
  topLevel: NodeTableRes,
});

export const OutlineQuery = S.object({
  root: S.optional(NodeIdStr),
  depth: S.optional(S.integer({ minimum: 0, maximum: 32 })),
  maxNodes: S.optional(S.integer({ minimum: 1, maximum: 5000 })),
  cursor: S.optional(Cursor),
  minSeq: S.optional(MinSeq),
});
export const OutlineRes = S.object({
  pageId: Uuid,
  seq: Seq,
  outline: S.string({ description: 'One line per node: `<indent><id> <type> "<name>" x,y wxh` (+ ` [+N: 3 rect, 2 text]` when collapsed).' }),
  truncated: S.boolean(),
  nextCursor: S.nullable(Cursor),
});

export const GetNodesReq = S.object({
  ids: S.array(NodeIdStr, { minItems: 1, maxItems: 10_000 }),
  fields: S.optional(Fields),
  childDepth: S.optional(S.integer({ minimum: 0, maximum: 64 })),
  cursor: S.optional(Cursor),
  minSeq: S.optional(MinSeq),
});

export const SearchNodesReq = S.object({
  name: S.optional(S.string({ maxLength: 200 })),
  nameRegex: S.optional(S.string({ maxLength: 200 })),
  types: S.optional(S.array(S.enum(CREATABLE_TYPES))),
  text: S.optional(S.string({ maxLength: 200 })),
  region: S.optional(S.object({ x: S.number(), y: S.number(), w: S.number({ minimum: 0 }), h: S.number({ minimum: 0 }), mode: S.optional(S.enum(['intersects', 'contains'])) })),
  within: S.optional(NodeIdStr),
  maxDepth: S.optional(S.integer({ minimum: 1, maximum: 64 })),
  fields: S.optional(Fields),
  limit: S.optional(S.integer({ minimum: 1, maximum: 1000 })),
  cursor: S.optional(Cursor),
  minSeq: S.optional(MinSeq),
});

export const ChangesQuery = S.object({ since: Seq, limit: S.optional(S.integer({ minimum: 1, maximum: 5000 })) });
export const ChangesRes = S.object({
  pageId: Uuid,
  seq: Seq,
  created: S.array(NodeIdStr),
  changed: S.array(NodeIdStr),
  deleted: S.array(NodeIdStr),
  /** clientIds that authored the changes (to tell "mine" from "others"). */
  authors: S.array(S.integer()),
  truncated: S.boolean(),
});

export const RenderQuery = S.object({
  ids: S.optional(S.string({ description: 'Comma-separated node ids.' })),
  x: S.optional(S.number()),
  y: S.optional(S.number()),
  w: S.optional(S.number({ minimum: 1 })),
  h: S.optional(S.number({ minimum: 1 })),
  maxSize: S.optional(S.integer({ minimum: 64, maximum: 2048 })),
  format: S.optional(S.enum(['png', 'svg'])),
  minSeq: S.optional(MinSeq),
});

// ---------------------------------------------------------------- route table

export interface RouteDef {
  method: HttpMethod;
  path: string;
  summary: string;
  /** none = public; user = session cookie (+ CSRF rules) or `Authorization: Bearer linora_pat_...`. */
  auth: 'none' | 'user';
  /** PAT scope required (sessions have every scope). */
  scope?: 'files:read' | 'files:write' | 'projects:admin';
  /** Minimum project role, resolved from the path's projectId / fileId (tenant isolation). */
  role?: 'owner' | 'editor' | 'viewer';
  query?: TSchema;
  body?: TSchema;
  /** null = 204; 'binary' = documented binary body. */
  response: TSchema | null | 'binary';
  /** Which tier answers (the API service proxies docworker/realtime routes). */
  tier: 'api' | 'docworker' | 'realtime';
}

const F = '/v1/files/:fileId';
const P = `${F}/pages/:pageId`;

export const API = {
  signup: { method: 'POST', path: '/v1/auth/signup', summary: 'Create an account and start a session.', auth: 'none', body: SignupReq, response: MeRes, tier: 'api' },
  login: { method: 'POST', path: '/v1/auth/login', summary: 'Start a session (sets the linora_session cookie).', auth: 'none', body: LoginReq, response: MeRes, tier: 'api' },
  logout: { method: 'POST', path: '/v1/auth/logout', summary: 'End the current session.', auth: 'user', response: null, tier: 'api' },
  me: { method: 'GET', path: '/v1/me', summary: 'Current user.', auth: 'user', response: MeRes, tier: 'api' },
  realtimeToken: { method: 'POST', path: '/v1/realtime/token', summary: 'Mint a short-lived signed token for the realtime WebSocket of one file.', auth: 'user', scope: 'files:read', body: RealtimeTokenReq, response: RealtimeTokenRes, tier: 'api' },

  listSessions: { method: 'GET', path: '/v1/me/sessions', summary: 'Your active browser sessions (browser session only).', auth: 'user', response: S.array(SessionDto), tier: 'api' },
  revokeSession: { method: 'DELETE', path: '/v1/me/sessions/:sessionId', summary: 'Sign out one of your sessions (its realtime sockets are closed). Revoking the current one also clears its cookies.', auth: 'user', response: null, tier: 'api' },
  revokeOtherSessions: { method: 'POST', path: '/v1/me/sessions/revoke-others', summary: 'Sign out every session except the current one.', auth: 'user', response: RevokeOtherSessionsRes, tier: 'api' },

  listTokens: { method: 'GET', path: '/v1/tokens', summary: 'Personal access tokens.', auth: 'user', response: S.array(TokenDto), tier: 'api' },
  createToken: { method: 'POST', path: '/v1/tokens', summary: 'Create a scoped personal access token (agents, scripts, MCP).', auth: 'user', body: CreateTokenReq, response: CreateTokenRes, tier: 'api' },
  revokeToken: { method: 'DELETE', path: '/v1/tokens/:tokenId', summary: 'Revoke a token (open sockets minted from it are closed).', auth: 'user', response: null, tier: 'api' },

  listProjects: { method: 'GET', path: '/v1/projects', summary: 'Projects you are a member of.', auth: 'user', scope: 'files:read', response: S.array(ProjectDto), tier: 'api' },
  createProject: { method: 'POST', path: '/v1/projects', summary: 'Create a project (you become owner).', auth: 'user', scope: 'projects:admin', body: CreateProjectReq, response: ProjectDto, tier: 'api' },
  updateProject: { method: 'PATCH', path: '/v1/projects/:projectId', summary: 'Rename a project.', auth: 'user', scope: 'projects:admin', role: 'owner', body: UpdateProjectReq, response: ProjectDto, tier: 'api' },
  deleteProject: { method: 'DELETE', path: '/v1/projects/:projectId', summary: 'Delete a project (soft delete).', auth: 'user', scope: 'projects:admin', role: 'owner', response: null, tier: 'api' },
  listMembers: { method: 'GET', path: '/v1/projects/:projectId/members', summary: 'Project members.', auth: 'user', scope: 'files:read', role: 'viewer', response: S.array(MemberDto), tier: 'api' },
  addMember: { method: 'POST', path: '/v1/projects/:projectId/members', summary: 'Add an existing user by email.', auth: 'user', scope: 'projects:admin', role: 'owner', body: AddMemberReq, response: MemberDto, tier: 'api' },
  updateMember: { method: 'PATCH', path: '/v1/projects/:projectId/members/:userId', summary: 'Change a member role.', auth: 'user', scope: 'projects:admin', role: 'owner', body: UpdateMemberReq, response: MemberDto, tier: 'api' },
  removeMember: { method: 'DELETE', path: '/v1/projects/:projectId/members/:userId', summary: 'Remove a member (their sockets are closed).', auth: 'user', scope: 'projects:admin', role: 'owner', response: null, tier: 'api' },
  listAudit: { method: 'GET', path: '/v1/projects/:projectId/audit', summary: 'Membership and permission audit log.', auth: 'user', scope: 'projects:admin', role: 'owner', query: S.object({ cursor: S.optional(Cursor) }), response: S.object({ entries: S.array(AuditEntryDto), nextCursor: S.nullable(Cursor) }), tier: 'api' },

  listFiles: { method: 'GET', path: '/v1/projects/:projectId/files', summary: 'Files in a project.', auth: 'user', scope: 'files:read', role: 'viewer', response: S.array(FileDto), tier: 'api' },
  createFile: { method: 'POST', path: '/v1/projects/:projectId/files', summary: 'Create a file with one empty page.', auth: 'user', scope: 'files:write', role: 'editor', body: CreateFileReq, response: FileDetailRes, tier: 'api' },
  getFile: { method: 'GET', path: F, summary: 'File with its pages.', auth: 'user', scope: 'files:read', role: 'viewer', response: FileDetailRes, tier: 'api' },
  updateFile: { method: 'PATCH', path: F, summary: 'Rename a file.', auth: 'user', scope: 'files:write', role: 'editor', body: UpdateFileReq, response: FileDto, tier: 'api' },
  deleteFile: { method: 'DELETE', path: F, summary: 'Delete a file (soft delete).', auth: 'user', scope: 'files:write', role: 'editor', response: null, tier: 'api' },
  allocClientId: { method: 'POST', path: `${F}/client-ids`, summary: 'Allocate a clientId (node id space) for HTTP batches that create nodes.', auth: 'user', scope: 'files:write', role: 'editor', response: ClientIdRes, tier: 'api' },

  createPage: { method: 'POST', path: `${F}/pages`, summary: 'Add a page.', auth: 'user', scope: 'files:write', role: 'editor', body: CreatePageReq, response: PageDto, tier: 'api' },
  updatePage: { method: 'PATCH', path: P, summary: 'Rename or reorder a page.', auth: 'user', scope: 'files:write', role: 'editor', body: UpdatePageReq, response: PageDto, tier: 'api' },
  deletePage: { method: 'DELETE', path: P, summary: 'Delete a page (a file keeps at least one).', auth: 'user', scope: 'files:write', role: 'editor', response: null, tier: 'api' },

  snapshot: { method: 'GET', path: `${P}/snapshot`, summary: 'Binary page snapshot (gzip; headers X-Linora-Seq, ETag). Then subscribe over the realtime API with sinceSeq.', auth: 'user', scope: 'files:read', role: 'viewer', response: 'binary', tier: 'api' },
  applyOps: { method: 'POST', path: `${P}/ops`, summary: 'Apply a batch of ops through the realtime pipeline (validated, sequenced, journaled, broadcast).', auth: 'user', scope: 'files:write', role: 'editor', body: ApplyOpsReq, response: ApplyOpsRes, tier: 'realtime' },

  summary: { method: 'GET', path: `${P}/summary`, summary: 'Counts by type, bounds, top-level frames.', auth: 'user', scope: 'files:read', role: 'viewer', query: SummaryQuery, response: SummaryRes, tier: 'docworker' },
  outline: { method: 'GET', path: `${P}/outline`, summary: 'Depth/size-limited text outline of the layer tree.', auth: 'user', scope: 'files:read', role: 'viewer', query: OutlineQuery, response: OutlineRes, tier: 'docworker' },
  getNodes: { method: 'POST', path: `${P}/nodes/get`, summary: 'Nodes by id with field selection and optional descendants.', auth: 'user', scope: 'files:read', role: 'viewer', body: GetNodesReq, response: NodeTableRes, tier: 'docworker' },
  searchNodes: { method: 'POST', path: `${P}/nodes/search`, summary: 'Find nodes by name, type, text, region or ancestor, paged.', auth: 'user', scope: 'files:read', role: 'viewer', body: SearchNodesReq, response: NodeTableRes, tier: 'docworker' },
  changes: { method: 'GET', path: `${P}/changes`, summary: 'Ids created/changed/deleted since a seq.', auth: 'user', scope: 'files:read', role: 'viewer', query: ChangesQuery, response: ChangesRes, tier: 'docworker' },
  render: { method: 'GET', path: `${P}/render`, summary: 'PNG or SVG of nodes or a region.', auth: 'user', scope: 'files:read', role: 'viewer', query: RenderQuery, response: 'binary', tier: 'docworker' },
} as const satisfies Record<string, RouteDef>;

export type ApiRoute = keyof typeof API;
type Def<R extends ApiRoute> = (typeof API)[R];
export type ApiBody<R extends ApiRoute> = Def<R> extends { body: infer B } ? Static<B> : never;
export type ApiQuery<R extends ApiRoute> = Def<R> extends { query: infer Q } ? Static<Q> : never;
export type ApiResponse<R extends ApiRoute> = Def<R> extends { response: infer T } ? (T extends 'binary' ? Uint8Array : T extends null ? void : Static<T>) : never;

/** Fills `:param` segments. */
export function apiPath(route: ApiRoute, params: Record<string, string> = {}): string {
  return API[route].path.replace(/:(\w+)/g, (_, k: string) => {
    const v = params[k];
    if (v === undefined) throw new Error(`missing route param ${k}`);
    return encodeURIComponent(v);
  });
}

export const API_VERSION = 'v1';
export const SESSION_COOKIE = 'linora_session';
export const SNAPSHOT_SEQ_HEADER = 'X-Linora-Seq';
export const OPS_BINARY_CONTENT_TYPE = 'application/vnd.linora.ops';
