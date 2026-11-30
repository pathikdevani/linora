// Query handlers (routes with tier 'docworker' in shared/src/api.ts). Inputs are already schema-validated by
// the server; these turn them into DocQueries calls on a fresh page and shape the public responses. All
// work is synchronous over the doc's columns except journal reads for old `changes` ranges and render.

import { createHash } from 'node:crypto';
import type { Doc } from '@linorahq/doc';
import {
  NODE_KIND_NAME,
  formatNodeId,
  kindFromName,
  parseNodeId,
  type ApiBody,
  type ApiQuery,
  type ApiResponse,
  type FindBudget,
  type FindQuery,
  type NodeField,
  type NodeKind,
} from '@linorahq/shared';
import { Accumulator, opsChanges } from '../changes.ts';
import { decodeOps } from '../materialize.ts';
import type { Store } from '../store.ts';
import type { CachedPage } from '../worker/page.ts';
import { missingRow, outlineText, rectArray, resolveFields, row } from './format.ts';
import { queries } from './provider.ts';
import { checkRegex } from './regex.ts';

export class QueryError extends Error {
  readonly status: number;
  readonly code: 'bad_request' | 'unauthorized' | 'forbidden' | 'not_found' | 'unavailable' | 'too_large' | 'internal';
  readonly fields?: Record<string, string>;
  readonly retryAfterS?: number;
  constructor(status: number, code: QueryError['code'], message: string, fields?: Record<string, string>, retryAfterS?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.retryAfterS = retryAfterS;
  }
}

export const badRequest = (message: string, fields?: Record<string, string>) => new QueryError(400, 'bad_request', message, fields);

/** Max rows in one nodes/get response (then truncated + nextCursor). */
export const MAX_GET_ROWS = 10_000;
/** Journal rows / distinct ids read for one old-range `changes` answer. */
export const MAX_JOURNAL_CHANGE_ROWS = 50_000;
export const MAX_JOURNAL_CHANGE_IDS = 200_000;

function nodeIdArg(doc: Doc, s: string | undefined, field: string): number | undefined {
  if (s === undefined) return undefined;
  const id = parseNodeId(s);
  if (id === null) throw badRequest(`${field}: not a node id`, { [field]: 'not a node id "client:counter"' });
  if (!doc.has(id)) throw badRequest(`${field}: no such node ${s}`, { [field]: `no such node ${s}` });
  return id;
}

function hashOf(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 12);
}

// ---------------------------------------------------------------- summary

export function summary(page: CachedPage, q: ApiQuery<'summary'>): ApiResponse<'summary'> {
  const doc = page.doc;
  const limit = q.topLevelLimit ?? 50;
  const s = queries.summary(doc, limit);
  const columns: NodeField[] = ['id', 'type', 'name', 'bounds', 'childCount'];
  const rows = s.topLevel.map((e) => [formatNodeId(e.id), NODE_KIND_NAME[e.kind], e.name, rectArray(e.bounds), e.childCount]);
  const counts: Record<string, number> = {};
  for (const [k, n] of Object.entries(s.countsByKind)) if (n) counts[k] = n;
  return {
    pageId: page.pageId,
    seq: doc.seq,
    nodeCount: s.nodeCount,
    bounds: s.bounds ? rectArray(s.bounds) : null,
    countsByType: counts,
    topLevel: { pageId: page.pageId, seq: doc.seq, columns, rows, total: s.topLevelTotal, truncated: s.topLevelTotal > rows.length, nextCursor: null },
  };
}

// ---------------------------------------------------------------- outline

export function outline(page: CachedPage, q: ApiQuery<'outline'>): ApiResponse<'outline'> {
  const doc = page.doc;
  const root = nodeIdArg(doc, q.root, 'root') ?? 0;
  let res;
  try {
    res = queries.outline(doc, { root, depth: q.depth ?? 2, maxNodes: q.maxNodes ?? 200, cursor: q.cursor });
  } catch (err) {
    if (q.cursor) throw badRequest('cursor: not valid for this outline', { cursor: (err as Error).message });
    throw err;
  }
  const isFirstPage = res.entries.length > 0 && res.entries[0].id === root;
  return { pageId: page.pageId, seq: doc.seq, outline: outlineText(res.entries, isFirstPage), truncated: res.nextCursor !== null, nextCursor: res.nextCursor };
}

// ---------------------------------------------------------------- nodes/get

interface GetCursor {
  q: string;
  /** Index into the de-duplicated ids. */
  i: number;
  /** Rows of ids[i]'s subtree already returned. */
  n: number;
  /** Last returned node id (resume anchor). */
  a: number;
}

export function getNodes(page: CachedPage, body: ApiBody<'getNodes'>): ApiResponse<'getNodes'> {
  const doc = page.doc;
  const fields = resolveFields(body.fields);
  const depth = body.childDepth ?? 0;
  const ids = [...new Set(body.ids)];
  const qh = hashOf('get', ids, fields, depth);
  let cur: GetCursor = { q: qh, i: 0, n: 0, a: -1 };
  if (body.cursor) cur = decodeCursor<GetCursor>(body.cursor, qh);
  const rows: unknown[][] = [];
  let total = 0;
  let next: GetCursor | null = null;
  let lastEmitted = -1;
  let lastI = -1;
  for (let i = 0; i < ids.length; i++) {
    const idStr = ids[i];
    const id = parseNodeId(idStr);
    const h = id === null ? -1 : doc.handleOf(id);
    if (h < 0) {
      total++;
      if (i > cur.i || (i === cur.i && cur.n === 0)) {
        if (rows.length < MAX_GET_ROWS) rows.push(missingRow(idStr, fields));
        else if (!next) next = { q: qh, i, n: 0, a: -1 };
      }
      continue;
    }
    // resume rule inside the cursor's subtree: after the anchor while it lives, else by count
    let skipping = i < cur.i ? Infinity : i === cur.i ? cur.n : 0;
    const byAnchor = i === cur.i && cur.n > 0 && doc.handleOf(cur.a) >= 0;
    let k = 0;
    // rows of this subtree returned before this response (cursor) plus in it
    let doneHere = i === cur.i ? cur.n : 0;
    doc.forEachPreorder(id!, (hh, d) => {
      total++;
      k++;
      if (skipping > 0) {
        if (byAnchor) {
          if (doc.idOf(hh) === cur.a) skipping = 0;
        } else skipping--;
      } else if (!next) {
        if (rows.length < MAX_GET_ROWS) {
          rows.push(row(doc, hh, fields));
          doneHere++;
          lastEmitted = doc.idOf(hh);
          lastI = i;
        } else next = { q: qh, i, n: lastI === i ? doneHere : 0, a: lastI === i ? lastEmitted : -1 };
      }
      return d < depth;
    });
  }
  return { pageId: page.pageId, seq: doc.seq, columns: fields, rows, total, truncated: next !== null, nextCursor: next ? encodeCursor(next) : null };
}

function encodeCursor(c: object): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

function decodeCursor<T extends { q: string }>(s: string, qh: string): T {
  let c: T;
  try {
    c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as T;
  } catch {
    throw badRequest('cursor: malformed', { cursor: 'malformed cursor' });
  }
  if (!c || typeof c !== 'object' || c.q !== qh) throw badRequest('cursor: belongs to a different query', { cursor: 'cursor belongs to a different query' });
  return c;
}

// ---------------------------------------------------------------- nodes/search

/** Errors packages/doc throws for a bad query field (e.g. a nameRegex the linear engine cannot run). */
function fieldError(err: unknown): { field: string; message: string } | null {
  if (!err || typeof err !== 'object') return null;
  const f = (err as { field?: unknown }).field;
  return typeof f === 'string' && f.length <= 64 ? { field: f, message: (err as Error).message } : null;
}

/** `budget` bounds the walk (SR-01): when it runs out the answer is truncated with a cursor that resumes the scan. */
export function searchNodes(page: CachedPage, body: ApiBody<'searchNodes'>, budget: FindBudget = {}): ApiResponse<'getNodes'> {
  const doc = page.doc;
  const fields = resolveFields(body.fields);
  if (body.nameRegex !== undefined) {
    const why = checkRegex(body.nameRegex);
    if (why) throw badRequest(`nameRegex: ${why}`, { nameRegex: why });
  }
  const q: FindQuery = {};
  if (body.name !== undefined) q.name = body.name;
  if (body.nameRegex !== undefined) q.nameRegex = body.nameRegex;
  if (body.text !== undefined) q.text = body.text;
  if (body.types?.length) q.kinds = body.types.map((t) => kindFromName(t) as NodeKind);
  if (body.region) q.region = { x: body.region.x, y: body.region.y, w: body.region.w, h: body.region.h, mode: body.region.mode ?? 'intersects' };
  const within = nodeIdArg(doc, body.within, 'within');
  if (within !== undefined) q.within = within;
  if (body.maxDepth !== undefined) q.maxDepth = body.maxDepth;
  let res;
  try {
    res = queries.find(doc, q, body.limit ?? 100, body.cursor, budget);
  } catch (err) {
    const fe = fieldError(err);
    if (fe) throw badRequest(`${fe.field}: ${fe.message}`, { [fe.field]: fe.message });
    if (body.cursor) throw badRequest('cursor: not valid for this search', { cursor: (err as Error).message });
    throw err;
  }
  const rows: unknown[][] = [];
  for (const id of res.ids) {
    const h = doc.handleOf(id);
    if (h >= 0) rows.push(row(doc, h, fields));
  }
  return { pageId: page.pageId, seq: doc.seq, columns: fields, rows, total: res.total, truncated: res.truncated || res.nextCursor !== null, nextCursor: res.nextCursor };
}

// ---------------------------------------------------------------- changes

/** `deadline` (performance.now() ms): a journal read still running then is cut off with 503 (SR-01 guard). */
export async function changes(page: CachedPage, q: ApiQuery<'changes'>, store: Store, deadline = Infinity): Promise<ApiResponse<'changes'>> {
  const limit = q.limit ?? 500;
  const seq = page.doc.seq;
  const base = { pageId: page.pageId, seq };
  if (q.since >= seq) return { ...base, created: [], changed: [], deleted: [], authors: [], truncated: false };
  if (page.ring.covers(q.since)) return { ...base, ...page.ring.answer(q.since, limit) };
  const oldest = await store.oldestJournalSeq(page.pageId);
  if (oldest === null || q.since + 1 < oldest) {
    throw badRequest('since: older than the retained journal; re-read the page', { since: `oldest answerable since is ${oldest === null ? seq : oldest - 1}` });
  }
  const acc = new Accumulator();
  let rows = 0;
  let ids = 0;
  let cut = false;
  // read only up to the ring's floor; the ring answers the rest exactly
  const until = Math.min(seq, page.ring.floor);
  let late = false;
  await store.journal(page.pageId, q.since, until, (batch) => {
    if (cut) return;
    if (performance.now() > deadline) {
      cut = late = true;
      return;
    }
    for (const r of batch) {
      if (++rows > MAX_JOURNAL_CHANGE_ROWS || ids > MAX_JOURNAL_CHANGE_IDS) {
        cut = true;
        return;
      }
      const c = opsChanges(decodeOps(r.ops));
      ids += c.created.length + c.changed.length + c.deleted.length;
      acc.batch(r.clientId, c.created, c.changed, c.deleted);
    }
  });
  if (late) throw new QueryError(503, 'unavailable', 'changes took too long; ask for a newer since', undefined, 1);
  if (!cut) page.ring.addTo(acc, until);
  const a = acc.result(limit);
  return { ...base, ...a, truncated: a.truncated || cut };
}
