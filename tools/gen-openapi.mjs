#!/usr/bin/env node
// tools/gen-openapi.mjs: emits docs/api/openapi.json (OpenAPI 3.1) from the route table and JSON Schemas in
// shared/src/api.ts (ADR 0022: one source, never hand-written). `--check` exits 1 when the file is stale.
// Every exported schema of api.ts becomes a named component; nested uses of the same object become $refs.
// Authorization metadata from each RouteDef is emitted as x-linora-scope / x-linora-role / x-linora-tier.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
export const OUT = join(ROOT, 'docs/api/openapi.json');
/** The project website (GitHub Pages, ADR 0026), linked as the document's externalDocs. */
const SITE_URL = 'https://pathikdevani.github.io/linora/';

const ERRORS = {
  400: 'Invalid request (schema, format, Content-Type or query parameters); `fields` names the offending paths.',
  401: 'Missing, invalid, expired or revoked credentials.',
  403: 'Authenticated but not allowed: PAT scope, project role, session-only route, or CSRF/Origin check failed.',
  404: 'Not found, or not visible to the caller (non-member, foreign tenant, PAT allow-list).',
  409: 'Conflict with the current state (duplicate, last owner, limits).',
  413: 'Body larger than the route limit.',
  429: 'Rate limited; see Retry-After.',
  503: 'Temporarily unavailable (dependency down, load shedding); see Retry-After.',
};

const BINARY = {
  snapshot: { 'application/vnd.linora.snapshot': { schema: { type: 'string', contentMediaType: 'application/vnd.linora.snapshot', description: 'Canonical page snapshot, served with Content-Encoding: gzip (headers X-Linora-Seq, ETag).' } } },
  render: {
    'image/png': { schema: { type: 'string', contentMediaType: 'image/png' } },
    'image/svg+xml': { schema: { type: 'string', contentMediaType: 'image/svg+xml' } },
  },
};

function tagOf(name, path) {
  if (path.startsWith('/v1/auth') || name === 'me' || name === 'realtimeToken') return 'auth';
  if (path.startsWith('/v1/me')) return 'auth';
  if (path.startsWith('/v1/tokens')) return 'tokens';
  if (path.includes('/members') || path.includes('/audit')) return 'members';
  if (path.startsWith('/v1/projects') && !path.endsWith('/files')) return 'projects';
  if (path.endsWith('/snapshot') || path.endsWith('/ops')) return 'content';
  if (path.includes('/pages/:pageId/') ) return 'queries';
  if (path.includes('/pages')) return 'pages';
  return 'files';
}

function isSchema(v) {
  return v && typeof v === 'object' && !Array.isArray(v) && (typeof v.type === 'string' || Array.isArray(v.anyOf) || 'const' in v);
}

export async function generate() {
  const api = await import(join(ROOT, 'shared/src/api.ts'));
  const { API, API_VERSION, SESSION_COOKIE, OPS_BINARY_CONTENT_TYPE } = api;
  const { PROTOCOL_VERSION } = await import(join(ROOT, 'shared/src/messages.ts'));

  // Named components: every exported schema object, by identity.
  const names = new Map();
  for (const [k, v] of Object.entries(api)) if (isSchema(v) && !names.has(v)) names.set(v, k);
  const used = new Set();
  const ref = (schema, self) => JSON.parse(JSON.stringify(schema, function (key, value) {
    if (key !== '' && names.has(value) && value !== self) {
      used.add(names.get(value));
      return { $ref: `#/components/schemas/${names.get(value)}` };
    }
    return value;
  }));
  const schemaRef = (s) => {
    if (names.has(s)) {
      used.add(names.get(s));
      return { $ref: `#/components/schemas/${names.get(s)}` };
    }
    return ref(s, null);
  };

  const paths = {};
  for (const [name, def] of Object.entries(API)) {
    const oaPath = def.path.replace(/:(\w+)/g, '{$1}');
    const params = [...def.path.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }));
    if (def.query) {
      const q = def.query;
      for (const [pn, ps] of Object.entries(q.properties)) params.push({ name: pn, in: 'query', required: (q.required ?? []).includes(pn), schema: ref(ps, null) });
    }
    const op = {
      operationId: name,
      summary: def.summary,
      tags: [tagOf(name, def.path)],
      'x-linora-tier': def.tier,
    };
    if (def.scope) op['x-linora-scope'] = def.scope;
    if (def.role) op['x-linora-role'] = def.role;
    if (params.length) op.parameters = params;
    if (def.body) {
      const content = { 'application/json': { schema: schemaRef(def.body) } };
      if (name === 'applyOps') content[OPS_BINARY_CONTENT_TYPE] = { schema: { type: 'string', contentMediaType: OPS_BINARY_CONTENT_TYPE, description: 'codec.ts op list; clientGrant/clientSeq in X-Linora-Client-Grant / X-Linora-Client-Seq headers.' } };
      op.requestBody = { required: true, content };
    }
    const responses = {};
    if (def.response === null) responses['204'] = { description: 'Done.' };
    else if (def.response === 'binary') responses['200'] = { description: 'Binary body.', content: BINARY[name] ?? { 'application/octet-stream': { schema: { type: 'string' } } } };
    else responses['200'] = { description: 'OK.', content: { 'application/json': { schema: schemaRef(def.response) } } };
    if (name === 'snapshot') responses['304'] = { description: 'Not modified (If-None-Match matched the ETag).' };
    const codes = new Set([400, 429]);
    if (def.auth === 'user' || name === 'login') codes.add(401);
    if (def.auth === 'user' || def.method !== 'GET') codes.add(403);
    if (def.role || def.path.includes(':') || name === 'realtimeToken') codes.add(404);
    if (def.method !== 'GET') codes.add(413);
    if (['signup', 'createToken', 'addMember', 'updateMember', 'removeMember', 'createPage', 'deletePage', 'applyOps'].includes(name)) codes.add(409);
    if (def.tier !== 'api' || ['signup', 'login', 'allocClientId', 'snapshot'].includes(name)) codes.add(503);
    for (const c of [...codes].sort()) responses[String(c)] = { $ref: `#/components/responses/E${c}` };
    op.responses = responses;
    op.security = def.auth === 'none' ? [] : [{ session: [] }, { pat: def.scope ? [def.scope] : [] }];
    paths[oaPath] ??= {};
    paths[oaPath][def.method.toLowerCase()] = op;
  }

  const components = { schemas: {}, responses: {} };
  for (const [c, description] of Object.entries(ERRORS)) components.responses[`E${c}`] = { description, content: { 'application/json': { schema: schemaRef(api.ApiError) } } };
  // Resolve components transitively (a component may reference others).
  const done = new Set();
  while ([...used].some((n) => !done.has(n))) {
    for (const n of [...used].sort()) {
      if (done.has(n)) continue;
      done.add(n);
      components.schemas[n] = ref(api[n], api[n]);
    }
  }
  components.schemas = Object.fromEntries(Object.entries(components.schemas).sort(([a], [b]) => a.localeCompare(b)));
  components.securitySchemes = {
    session: {
      type: 'apiKey',
      in: 'cookie',
      name: SESSION_COOKIE,
      description: `Browser session (HttpOnly, SameSite=Lax; "__Host-${SESSION_COOKIE}" in production). Every non-GET request must also send X-CSRF-Token (from the X-CSRF-Token response header of signup/login/me, or the linora_csrf cookie) and an allowed Origin.`,
    },
    pat: { type: 'http', scheme: 'bearer', bearerFormat: 'linora_pat_<43 base64url chars>', description: 'Personal access token with scopes files:read, files:write, projects:admin and an optional project allow-list. Cannot manage tokens or log out.' },
  };

  return {
    openapi: '3.1.0',
    info: {
      title: 'Linora API',
      version: API_VERSION,
      description: `Public versioned API (ADR 0022), generated from shared/src/api.ts by tools/gen-openapi.mjs. Do not edit. Ops and presence also flow over the realtime WebSocket ${'/v1/realtime?file=<fileId>'} (protocol ${PROTOCOL_VERSION}, shared/src/messages.ts + codec.ts); mint its token with POST /v1/realtime/token. Authorization metadata: x-linora-scope (PAT scope), x-linora-role (minimum project role), x-linora-tier (answering tier).`,
      'x-protocol-version': PROTOCOL_VERSION,
    },
    externalDocs: { description: 'Linora docs: guides, architecture and the design of this API', url: SITE_URL },
    servers: [{ url: '/' }],
    tags: ['auth', 'tokens', 'projects', 'members', 'files', 'pages', 'content', 'queries'].map((name) => ({ name })),
    paths,
    components,
  };
}

export async function render() {
  return JSON.stringify(await generate(), null, 2) + '\n';
}

if (import.meta.main) {
  const text = await render();
  if (process.argv.includes('--check')) {
    let current = '';
    try {
      current = readFileSync(OUT, 'utf8');
    } catch {
      // missing file is stale
    }
    if (current !== text) {
      process.stderr.write('gen-openapi: docs/api/openapi.json is stale; run `node tools/gen-openapi.mjs`\n');
      process.exitCode = 1;
    } else process.stdout.write('gen-openapi: docs/api/openapi.json is current\n');
  } else {
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, text);
    process.stdout.write(`gen-openapi: wrote ${OUT} (${Object.keys(JSON.parse(text).paths).length} paths)\n`);
  }
}
