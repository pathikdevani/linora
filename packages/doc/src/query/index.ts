// DocQueries (shared/src/doc-api.ts): find, outline, summary and toSvg over a DocCore, for the doc
// workers (API queries, MCP reads, render) and UI search. One pre-order walk with an explicit
// transform stack gives page-space bounds in O(1) per node; matching reads the columns and arenas
// directly (no per-node objects or strings, except for listed results).

import {
  NODE_KIND_LABEL,
  NODE_KIND_NAME,
  NodeFlag,
  NodeKind,
  TextAlign,
  colorToHex,
  type DocQueries,
  type FindBudget,
  type FindQuery,
  type FindResult,
  type NodeId,
  type NodeKindName,
  type OutlineEntry,
  type OutlineOptions,
  type PageSummary,
  type Rect,
  type SvgOptions,
} from '@linorahq/shared';
import type { Doc } from '../doc.ts';
import { isContainer } from '../rules.ts';
import { lineHeightPx, wrapLines } from '../text/measure.ts';

// ---------------------------------------------------------------- cursors

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function b64(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i += 3) {
    const a = s.charCodeAt(i);
    const b = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
    const c = i + 2 < s.length ? s.charCodeAt(i + 2) : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < s.length ? B64[(n >> 6) & 63] : '') + (i + 2 < s.length ? B64[n & 63] : '');
  }
  return out;
}

function unb64(s: string): string | null {
  let out = '';
  for (let i = 0; i < s.length; i += 4) {
    const v = [0, 1, 2, 3].map((k) => (i + k < s.length ? B64.indexOf(s[i + k]) : 0));
    if (v.some((x) => x < 0)) return null;
    const n = (v[0] << 18) | (v[1] << 12) | (v[2] << 6) | v[3];
    out += String.fromCharCode((n >> 16) & 255);
    if (i + 2 < s.length) out += String.fromCharCode((n >> 8) & 255);
    if (i + 3 < s.length) out += String.fromCharCode(n & 255);
  }
  return out;
}

/** 32-bit FNV-1a of a string (query identity inside cursors). */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

interface CursorState {
  /** find: the last node whose match was decided (anchor). outline: entries already returned. */
  a: number;
  /** find: matches at or before the anchor (= returned by earlier pages). */
  n: number;
  q: number;
  /** find: 1 = the anchor's subtree was already skipped (do not descend on resume). */
  s?: number;
}

function encodeCursor(c: CursorState): string {
  return b64(c.s ? `${c.a}.${c.n}.${c.q}.${c.s}` : `${c.a}.${c.n}.${c.q}`);
}

function decodeCursor(s: string | undefined, q: number): CursorState | null {
  if (!s) return null;
  const raw = unb64(s);
  const m = raw ? /^(\d+)\.(\d+)\.(\d+)(?:\.(1))?$/.exec(raw) : null;
  if (!m || Number(m[3]) !== q) throw new Error('cursor does not belong to this query');
  return m[4] ? { a: Number(m[1]), n: Number(m[2]), q, s: 1 } : { a: Number(m[1]), n: Number(m[2]), q };
}

// ---------------------------------------------------------------- traversal with page transforms

/**
 * Pre-order walk of `root`'s subtree with each node's page-space matrix (node's own space) on a
 * stack. `visit(h, depth, m, o)` reads the matrix at m[o..o+6]; return false to skip the subtree,
 * null to stop the walk. withMatrix = false skips the transforms (queries without a region).
 * `from` (a descendant of root) resumes the walk right after `from` was visited, descending into
 * it when `fromDescend`; returns false (and visits nothing) when `from` is not under root.
 */
function walk(
  doc: Doc,
  root: number,
  visit: (h: number, depth: number, m: Float64Array, o: number) => boolean | void | null,
  withMatrix = true,
  from = -1,
  fromDescend = true,
): boolean {
  let h = root;
  let depth = 0;
  let resume = false;
  const chain: number[] = [];
  if (from >= 0 && from !== root) {
    for (let c = from; c !== root; c = doc.parent[c]) {
      if (c <= 0) return false;
      chain.push(c);
    }
    h = from;
    depth = chain.length;
    resume = true;
  }
  let m = new Float64Array(Math.max(64, depth + 2) * 6);
  if (withMatrix) {
    doc.worldMatrix(root, m.subarray(0, 6) as Float64Array);
    for (let i = chain.length - 1, d = 1; i >= 0; i--, d++) composeChild(doc, chain[i], m, (d - 1) * 6, d * 6);
  }
  const kf = doc.kindFlags;
  for (;;) {
    const o = depth * 6;
    let descend: boolean;
    if (resume) {
      descend = fromDescend;
      resume = false;
    } else {
      const r = visit(h, depth, m, o);
      if (r === null) return true;
      descend = r !== false;
    }
    let f = -1;
    if (descend && isContainer(kf[h] & 31)) f = doc.firstChild(h);
    if (f >= 0) {
      depth++;
      if ((depth + 1) * 6 > m.length) {
        const g = new Float64Array(m.length * 2);
        g.set(m);
        m = g;
      }
      h = f;
      if (withMatrix) composeChild(doc, h, m, (depth - 1) * 6, depth * 6);
      continue;
    }
    while (h !== root && doc.next[h] < 0) {
      h = doc.parent[h];
      depth--;
    }
    if (h === root) return true;
    h = doc.next[h];
    if (withMatrix) composeChild(doc, h, m, (depth - 1) * 6, depth * 6);
  }
}

/** m[to..] = m[from..] * local(h). */
function composeChild(doc: Doc, h: number, m: Float64Array, from: number, to: number): void {
  const r = doc.rotation ? doc.rotation[h] : 0;
  const x = doc.x[h];
  const y = doc.y[h];
  let a = 1;
  let b = 0;
  let c = 0;
  let d = 1;
  let e = x;
  let f = y;
  if (r !== 0) {
    const cx = doc.w[h] / 2;
    const cy = doc.h[h] / 2;
    a = Math.cos(r);
    b = Math.sin(r);
    c = -b;
    d = a;
    e = x + cx - a * cx + b * cy;
    f = y + cy - b * cx - a * cy;
  }
  const pa = m[from];
  const pb = m[from + 1];
  const pc = m[from + 2];
  const pd = m[from + 3];
  const pe = m[from + 4];
  const pf = m[from + 5];
  m[to] = pa * a + pc * b;
  m[to + 1] = pb * a + pd * b;
  m[to + 2] = pa * c + pc * d;
  m[to + 3] = pb * c + pd * d;
  m[to + 4] = pa * e + pc * f + pe;
  m[to + 5] = pb * e + pd * f + pf;
}

/** Page AABB of a node's own box (groups/pages: union of children via doc.boundsAt). */
function boxBounds(doc: Doc, h: number, m: Float64Array, o: number, out: Float64Array): void {
  const k = doc.kindAt(h);
  if (k === NodeKind.GROUP || k === NodeKind.PAGE) {
    const r = doc.boundsAt(h, 'page');
    if (!r) {
      out[0] = out[1] = Infinity;
      out[2] = out[3] = -Infinity;
      return;
    }
    out[0] = r.x;
    out[1] = r.y;
    out[2] = r.x + r.w;
    out[3] = r.y + r.h;
    return;
  }
  const w = doc.w[h];
  const hh = doc.h[h];
  out[0] = out[1] = Infinity;
  out[2] = out[3] = -Infinity;
  for (let i = 0; i < 4; i++) {
    const px = i & 1 ? w : 0;
    const py = i & 2 ? hh : 0;
    const X = m[o] * px + m[o + 2] * py + m[o + 4];
    const Y = m[o + 1] * px + m[o + 3] * py + m[o + 5];
    if (X < out[0]) out[0] = X;
    if (Y < out[1]) out[1] = Y;
    if (X > out[2]) out[2] = X;
    if (Y > out[3]) out[3] = Y;
  }
}

function rectOf(b: Float64Array): Rect {
  return Number.isFinite(b[0]) ? { x: b[0], y: b[1], w: b[2] - b[0], h: b[3] - b[1] } : { x: 0, y: 0, w: 0, h: 0 };
}

// ---------------------------------------------------------------- text search without allocation

/**
 * ASCII case-insensitive substring search in arena[start, end): `lo`/`up` are the needle's lower- and
 * upper-case bytes, so each arena byte is compared with two constants (no case folding per byte).
 */
function bytesContain(arena: Uint8Array, start: number, end: number, lo: Uint8Array, up: Uint8Array): boolean {
  const n = lo.length;
  if (n === 0) return true;
  const f0 = lo[0];
  const f1 = up[0];
  const last = end - n;
  outer: for (let i = start; i <= last; i++) {
    const c = arena[i];
    if (c !== f0 && c !== f1) continue;
    for (let k = 1; k < n; k++) {
      const d = arena[i + k];
      if (d !== lo[k] && d !== up[k]) continue outer;
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- find

/** Thrown by find for a query it refuses; `field` names the offending query field (HTTP 400). */
export class QueryError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = 'QueryError';
    this.field = field;
  }
}

/** nameRegex sees at most this many UTF-16 units of each name (ReDoS defence in depth, SR-01). */
export const REGEX_INPUT_CHARS = 256;

function linearRegexAvailable(): boolean {
  try {
    new RegExp('', 'l');
    return true;
  } catch {
    return false;
  }
}

/**
 * Null when `src` can run as nameRegex, else the user-facing reason. User patterns run only on
 * V8's linear-time engine (flag 'l', enabled by --enable-experimental-regexp-engine, which the doc
 * workers set at startup): never on a backtracking engine (SR-01). It rejects backreferences,
 * lookaround, inline flags and large counted repetition; without the engine every pattern is refused.
 */
export function checkNameRegex(src: string): string | null {
  if (typeof src !== 'string') return 'must be a string';
  try {
    new RegExp(src);
  } catch {
    return 'not a valid JavaScript regular expression';
  }
  try {
    new RegExp(src, 'l');
  } catch {
    return linearRegexAvailable()
      ? 'unsupported construct for safe matching (backreference, lookaround, inline flag or repetition count over ~100); simplify the pattern'
      : 'regex search is not available in this runtime (no linear-time regex engine)';
  }
  return null;
}

/** The exact RegExp find runs for `nameRegex` (linear-time engine); throws QueryError otherwise. */
export function compileNameRegex(src: string): RegExp {
  const why = checkNameRegex(src);
  if (why !== null) throw new QueryError('nameRegex', why);
  return new RegExp(src, 'l');
}

const perf = (globalThis as { performance?: { now(): number } }).performance;
const now: () => number = perf ? () => perf.now() : () => Date.now();

/** Work units between deadline checks; a regex test costs REGEX_WORK, so it is always followed by one. */
const CHECK_EVERY = 1024;
const REGEX_WORK = CHECK_EVERY;

function find(docCore: unknown, q: FindQuery, limit: number, cursor?: string, budget?: FindBudget): FindResult {
  const doc = docCore as Doc;
  const qh = hash(JSON.stringify(q));
  const cur = decodeCursor(cursor, qh);
  const root = q.within !== undefined ? doc.handleOf(q.within) : 0;
  if (root < 0) return { ids: [], total: 0, nextCursor: null, truncated: false };
  const nameNeedle = q.name !== undefined ? q.name.toLowerCase() : null;
  const re = q.nameRegex !== undefined ? compileNameRegex(q.nameRegex) : null;
  let kindMask = 0;
  if (q.kinds) for (const k of q.kinds) kindMask |= 1 << k;
  let textNeedle: Uint8Array | null = null;
  let textNeedleUp: Uint8Array | null = null;
  let textNeedleStr: string | null = null;
  if (q.text !== undefined) {
    const lower = q.text.toLowerCase();
    if (/^[\x00-\x7f]*$/.test(lower)) {
      textNeedle = Uint8Array.from(lower, (ch) => ch.charCodeAt(0));
      textNeedleUp = Uint8Array.from(lower.toUpperCase(), (ch) => ch.charCodeAt(0));
    } else textNeedleStr = lower;
  }
  const textRecs = doc.text.recs;
  const region = q.region;
  const maxDepth = q.maxDepth ?? Infinity;

  // budget: `work` counts visited nodes plus the cost of string tests; the clock is read every
  // CHECK_EVERY units and after every regex test
  const deadline = budget?.timeMs !== undefined ? now() + Math.max(0, budget.timeMs) : Infinity;
  const maxNodes = budget?.maxNodes !== undefined ? Math.max(1, budget.maxNodes) : Infinity;
  let work = 0;
  let nextCheck = CHECK_EVERY;
  let visited = 0;

  // name matches are computed once per interned name (by index) and once per kind label (unnamed)
  const testName = (s: string): boolean => {
    if (nameNeedle !== null) {
      work += 1 + (s.length >> 6);
      if (!s.toLowerCase().includes(nameNeedle)) return false;
    }
    if (re === null) return true;
    work += REGEX_WORK;
    return re.test(s.length > REGEX_INPUT_CHARS ? s.slice(0, REGEX_INPUT_CHARS) : s);
  };
  const byNameIdx = new Uint8Array(doc.names.strs.length); // 0 unknown, 1 match, 2 no match
  const byKind = new Uint8Array(32);
  const matchName = (h: number, kind: number): boolean => {
    const i = doc.names.byHandle.size > 0 ? doc.names.byHandle.get(h) : -1;
    if (i > 0) {
      if (byNameIdx[i] === 0) byNameIdx[i] = testName(doc.names.strs[i]) ? 1 : 2;
      return byNameIdx[i] === 1;
    }
    if (byKind[kind] === 0) byKind[kind] = testName(NODE_KIND_LABEL[kind as NodeKind]) ? 1 : 2;
    return byKind[kind] === 1;
  };

  // resume: walk on from the anchor (scanned nodes are never re-tested); when the anchor is gone or
  // no longer in scope, re-walk from the start and skip the matches earlier pages returned
  let from = -1;
  let fromDescend = true;
  let skipByCount = 0;
  let total = 0;
  if (cur) {
    const a = doc.handleOf(cur.a);
    if (a >= 0 && a !== root && anchorInScope(doc, root, a, q.visibleOnly === true, maxDepth, cur.s !== 1)) {
      from = a;
      fromDescend = cur.s !== 1;
      total = cur.n;
    } else skipByCount = cur.n;
  }
  const returnedBefore = cur ? cur.n : 0;

  const bb = new Float64Array(4);
  const ids: NodeId[] = [];
  let lastId = -1;
  let stopAt = -1;
  let stopDescend = true;
  /** Decides one node: counts and collects a match; returns whether to descend. */
  const decide = (h: number, depth: number, m: Float64Array, o: number): boolean => {
    const kf = doc.kindFlags[h];
    if (q.visibleOnly && (kf & NodeFlag.VISIBLE) === 0 && h !== 0) return false;
    if (depth > maxDepth) return false;
    if (h === root || depth === 0) return true;
    const kind = kf & 31;
    if (kindMask !== 0 && (kindMask & (1 << kind)) === 0) return true;
    if ((nameNeedle !== null || re !== null) && !matchName(h, kind)) return true;
    if (textNeedle !== null || textNeedleStr !== null) {
      if (kind !== NodeKind.TEXT) return true;
      const r = doc.aux![h];
      const len = textRecs.data[r * 3 + 1];
      work += len >> 6;
      if (textNeedle !== null) {
        const off = textRecs.data[r * 3];
        if (!bytesContain(doc.text.arena, off, off + len, textNeedle, textNeedleUp!)) return true;
      } else if (!doc.text.getString(r).toLowerCase().includes(textNeedleStr!)) return true;
    }
    if (region) {
      boxBounds(doc, h, m, o, bb);
      const rx2 = region.x + region.w;
      const ry2 = region.y + region.h;
      const hit = region.mode === 'contains' ? bb[0] >= region.x && bb[1] >= region.y && bb[2] <= rx2 && bb[3] <= ry2 : bb[0] <= rx2 && bb[2] >= region.x && bb[1] <= ry2 && bb[3] >= region.y;
      if (!hit) return true;
    }
    total++;
    if (skipByCount > 0) {
      skipByCount--;
      return true;
    }
    if (ids.length < limit) {
      lastId = doc.idOf(h);
      ids.push(lastId);
    }
    return true;
  };
  walk(
    doc,
    root,
    (h, depth, m, o) => {
      const descend = decide(h, depth, m, o);
      if (h === root) return descend; // the scope root is never an anchor
      visited++;
      work++;
      let stop = visited >= maxNodes;
      if (!stop && work >= nextCheck) {
        nextCheck = work + CHECK_EVERY;
        stop = now() > deadline;
      }
      if (stop) {
        stopAt = h;
        stopDescend = descend;
        return null;
      }
      return descend;
    },
    region !== undefined,
    from,
    fromDescend,
  );
  const returned = returnedBefore + ids.length;
  if (stopAt >= 0) {
    // budget ran out: resume the scan at the stop node while still collecting, else after the
    // last returned match (the rest of this page's total is unknown)
    const c: CursorState =
      ids.length < limit ? { a: doc.idOf(stopAt), n: skipByCount > 0 ? total : returned, q: qh, ...(stopDescend ? {} : { s: 1 }) } : { a: lastId, n: returned, q: qh };
    return { ids, total, nextCursor: encodeCursor(c), truncated: true };
  }
  const nextCursor = ids.length === limit && returned < total ? encodeCursor({ a: lastId, n: returned, q: qh }) : null;
  return { ids, total, nextCursor, truncated: false };
}

/**
 * The anchor is still under root with visible ancestors (visibleOnly). When the walk descends into it
 * on resume, it must itself be visible and within maxDepth; a skipped anchor (hidden or too deep when
 * it was decided) may be either.
 */
function anchorInScope(doc: Doc, root: number, a: number, visibleOnly: boolean, maxDepth: number, descend: boolean): boolean {
  let depth = 0;
  for (let c = a; c !== root; c = doc.parent[c]) {
    if (c <= 0) return false;
    if (visibleOnly && (c !== a || descend) && (doc.kindFlags[c] & NodeFlag.VISIBLE) === 0) return false;
    depth++;
  }
  return !descend || depth <= maxDepth;
}

// ---------------------------------------------------------------- outline

function entryOf(doc: Doc, h: number, depth: number, bounds: Rect): OutlineEntry {
  const kind = doc.kindAt(h) as NodeKind;
  return { id: doc.idOf(h), kind, name: doc.names.get(h), depth, bounds, childCount: isContainer(kind) ? doc.childCount(doc.idOf(h)) : 0 };
}

/**
 * Breadth-first budget: level by level (siblings in paint order) until maxNodes entries are chosen;
 * entries come back in pre-order. A listed container whose direct children are not all listed gets
 * `hidden` counts of those children by kind. The root is the first entry (depth 0).
 */
function outline(docCore: unknown, opts: OutlineOptions): { entries: OutlineEntry[]; nextCursor: string | null } {
  const doc = docCore as Doc;
  const root = opts.root !== undefined ? doc.handleOf(opts.root) : 0;
  if (root < 0) return { entries: [], nextCursor: null };
  // the cursor binds to root and depth; the budget may change between pages
  const qh = hash(`${opts.root ?? 0}|${opts.depth}`);
  const cur = decodeCursor(opts.cursor, qh);
  const skip = cur ? cur.a : 0;
  const budget = Math.max(1, opts.maxNodes);
  // BFS selection over handles (typed queue), skipping `skip` already-returned entries
  const chosen = new Uint8Array(doc.hwm);
  let queue = new Int32Array(1024);
  let qd = new Uint8Array(1024);
  let head = 0;
  let tail = 0;
  queue[tail] = root;
  qd[tail++] = 0;
  let seen = 0;
  let picked = 0;
  let more = false;
  while (head < tail) {
    const h = queue[head];
    const d = qd[head++];
    if (seen++ >= skip) {
      if (picked === budget) {
        more = true;
        break;
      }
      chosen[h] = 1;
      picked++;
    }
    if (d < opts.depth && isContainer(doc.kindAt(h))) {
      for (let c = doc.firstChild(h); c >= 0; c = doc.next[c]) {
        if (tail === queue.length) {
          const nq = new Int32Array(queue.length * 2);
          nq.set(queue);
          queue = nq;
          const nd = new Uint8Array(qd.length * 2);
          nd.set(qd);
          qd = nd;
        }
        queue[tail] = c;
        qd[tail++] = d + 1;
      }
    }
  }
  const entries: OutlineEntry[] = [];
  const bb = new Float64Array(4);
  walk(doc, root, (h, depth, m, o) => {
    if (!chosen[h]) return depth === 0 || depth < opts.depth;
    boxBounds(doc, h, m, o, bb);
    const e = entryOf(doc, h, depth, rectOf(bb));
    if (isContainer(e.kind) && e.childCount > 0) {
      let hidden: Partial<Record<NodeKindName, number>> | undefined;
      for (let c = doc.firstChild(h); c >= 0; c = doc.next[c]) {
        if (chosen[c]) continue;
        hidden ??= {};
        const name = NODE_KIND_NAME[doc.kindAt(c) as NodeKind];
        hidden[name] = (hidden[name] ?? 0) + 1;
      }
      if (hidden) e.hidden = hidden;
    }
    entries.push(e);
    return depth < opts.depth;
  });
  return { entries, nextCursor: more ? encodeCursor({ a: skip + picked, n: skip + picked, q: qh }) : null };
}

// ---------------------------------------------------------------- summary

function summary(docCore: unknown, topLevelLimit: number): PageSummary {
  const doc = docCore as Doc;
  const counts: Partial<Record<NodeKindName, number>> = {};
  const kf = doc.kindFlags;
  const byKind = new Float64Array(32);
  for (let h = 0; h < doc.hwm; h++) if ((kf[h] & 31) !== 31) byKind[kf[h] & 31]++;
  for (let k = 0; k < 32; k++) if (byKind[k] > 0 && k in NODE_KIND_NAME) counts[NODE_KIND_NAME[k as NodeKind]] = byKind[k];
  // children of the root: frames first, then the rest, each in paint order
  const kids: number[] = [];
  for (let c = doc.firstChild(0); c >= 0; c = doc.next[c]) if (doc.kindAt(c) === NodeKind.FRAME) kids.push(c);
  for (let c = doc.firstChild(0); c >= 0; c = doc.next[c]) if (doc.kindAt(c) !== NodeKind.FRAME) kids.push(c);
  const topLevel: OutlineEntry[] = [];
  for (let i = 0; i < kids.length && i < topLevelLimit; i++) {
    const h = kids[i];
    topLevel.push(entryOf(doc, h, 1, doc.boundsAt(h, 'page') ?? { x: 0, y: 0, w: 0, h: 0 }));
  }
  return { seq: doc.seq, nodeCount: doc.nodeCount, bounds: doc.boundsAt(0, 'page'), countsByKind: counts, topLevel, topLevelTotal: kids.length };
}

// ---------------------------------------------------------------- SVG

const XML_ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
/** Markup characters, plus everything outside XML 1.0 `Char` (C0 controls but tab/LF/CR, U+FFFE/U+FFFF, lone surrogates). */
const XML_UNSAFE = /[&<>"']|[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Escapes text for SVG: markup as entities, XML-illegal characters as U+FFFD (SR-15: resvg refuses them). */
export function esc(s: string): string {
  return s.replace(XML_UNSAFE, (c) => XML_ESC[c] ?? '\uFFFD');
}

function paint(attr: 'fill' | 'stroke', color: number): string {
  const a = (color >>> 24) & 255;
  if (a === 0) return ` ${attr}="none"`;
  const hex = colorToHex(color).slice(0, 7);
  return a === 255 ? ` ${attr}="${hex}"` : ` ${attr}="${hex}" ${attr}-opacity="${(a / 255).toFixed(3)}"`;
}

function num(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, '');
}

/** Max SVG elements per render (bounded output for the render route). */
export const MAX_SVG_NODES = 200_000;
/** Boxes smaller than this many output pixels are not drawn (frames: with their subtree). */
export const MIN_PX = 0.5;
/** Default cap on SVG output characters (SR-08); the build stops before passing it. */
export const MAX_SVG_CHARS = 32 * 1024 * 1024;
/** Characters of one text node rendered to SVG; longer text is cut with an ellipsis (SR-08). */
export const MAX_SVG_TEXT_CHARS = 4096;

function toSvg(docCore: unknown, opts: SvgOptions): string {
  const doc = docCore as Doc;
  // SR-08: count output while building and stop before the cap; read the clock every 256 elements
  const maxChars = opts.maxChars ?? MAX_SVG_CHARS;
  const deadline = opts.timeMs !== undefined ? now() + Math.max(0, opts.timeMs) : Infinity;
  let chars = 0;
  const parts: string[] = [];
  const out = {
    push(s: string): void {
      chars += s.length;
      if (chars > maxChars) throw new QueryError('region', 'too complex to render; render a smaller region or fewer ids');
      parts.push(s);
    },
  };
  const roots: number[] = [];
  if (opts.ids && opts.ids.length) for (const id of opts.ids) {
    const h = doc.handleOf(id);
    if (h >= 0) roots.push(h);
  }
  if (roots.length === 0) roots.push(0);
  // view box: the region, else the union of the roots' page bounds
  let view = opts.region ?? null;
  if (!view) {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const h of roots) {
      const b = doc.boundsAt(h, 'page');
      if (!b) continue;
      x0 = Math.min(x0, b.x);
      y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.w);
      y1 = Math.max(y1, b.y + b.h);
    }
    view = Number.isFinite(x0) ? { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) } : { x: 0, y: 0, w: 1, h: 1 };
  }
  const scale = opts.scale ?? 1;
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${num(view.w * scale)}" height="${num(view.h * scale)}" viewBox="${num(view.x)} ${num(view.y)} ${num(view.w)} ${num(view.h)}">`);
  if (opts.background !== undefined) out.push(`<rect x="${num(view.x)}" y="${num(view.y)}" width="${num(view.w)}" height="${num(view.h)}"${paint('fill', opts.background)}/>`);
  let elements = 0;
  let clipId = 0;
  const bb = new Float64Array(4);
  const vx1 = view.x + view.w;
  const vy1 = view.y + view.h;
  for (const r of roots) {
    const opened: number[] = []; // depth at which a <g> was opened
    walk(doc, r, (h, depth, m, o) => {
      while (opened.length && opened[opened.length - 1] >= depth) {
        opened.pop();
        out.push('</g>');
      }
      const kf = doc.kindFlags[h];
      const kind = kf & 31;
      if (h !== 0 && (kf & NodeFlag.VISIBLE) === 0) return false;
      if (elements >= MAX_SVG_NODES) return false;
      if ((elements & 255) === 255 && now() > deadline) throw new QueryError('region', 'took too long to build; render a smaller region');
      if (kind !== NodeKind.PAGE && kind !== NodeKind.GROUP) {
        boxBounds(doc, h, m, o, bb);
        const pad = (doc.strokeIdx && doc.strokeIdx[h] ? (doc.getAt(h, 19) as number) : 0) + 2;
        const outside = bb[2] + pad < view.x || bb[0] - pad > vx1 || bb[3] + pad < view.y || bb[1] - pad > vy1;
        // sub-pixel at the output scale (lines: only their length counts)
        const tiny = Math.max(bb[2] - bb[0], bb[3] - bb[1]) * scale < MIN_PX;
        if (kind === NodeKind.FRAME) {
          // a frame's children may overflow it, so only clipped or sub-pixel frames prune the subtree
          if (tiny || (outside && (kf & NodeFlag.CLIP) !== 0)) return false;
          if (outside) {
            elements++;
            return true;
          }
        } else if (outside || tiny) return false;
      }
      const tf = `matrix(${num(m[o])} ${num(m[o + 1])} ${num(m[o + 2])} ${num(m[o + 3])} ${num(m[o + 4])} ${num(m[o + 5])})`;
      const opacity = doc.opacity ? doc.opacity[h] : 255;
      const op = opacity !== 255 ? ` opacity="${(opacity / 255).toFixed(3)}"` : '';
      const w = doc.w[h];
      const hh = doc.h[h];
      const fill = doc.fills.a[doc.fillIdx[h]];
      const si = doc.strokeIdx ? doc.strokeIdx[h] : 0;
      const strokeColor = doc.strokes.a[si];
      const strokeW = si ? (doc.getAt(h, 19) as number) : 0;
      const st = si && strokeW > 0 ? `${paint('stroke', strokeColor)} stroke-width="${num(strokeW)}"` : '';
      elements++;
      switch (kind) {
        case NodeKind.PAGE:
          return true;
        case NodeKind.GROUP:
          if (op) {
            out.push(`<g${op}>`);
            opened.push(depth);
          }
          return true;
        case NodeKind.FRAME: {
          const radius = doc.radiusIdx ? (doc.getAt(h, 20) as number) : 0;
          const rx = radius ? ` rx="${num(radius)}"` : '';
          out.push(`<rect transform="${tf}" width="${num(w)}" height="${num(hh)}"${rx}${paint('fill', fill)}${st}${op}/>`);
          if (kf & NodeFlag.CLIP) {
            const id = `c${clipId++}`;
            out.push(`<clipPath id="${id}"><rect transform="${tf}" width="${num(w)}" height="${num(hh)}"${rx}/></clipPath><g clip-path="url(#${id})"${op}>`);
            opened.push(depth);
          } else if (op) {
            out.push(`<g${op}>`);
            opened.push(depth);
          }
          return true;
        }
        case NodeKind.RECT: {
          const radius = doc.radiusIdx ? (doc.getAt(h, 20) as number) : 0;
          out.push(`<rect transform="${tf}" width="${num(w)}" height="${num(hh)}"${radius ? ` rx="${num(radius)}"` : ''}${paint('fill', fill)}${st}${op}/>`);
          return true;
        }
        case NodeKind.ELLIPSE:
          out.push(`<ellipse transform="${tf}" cx="${num(w / 2)}" cy="${num(hh / 2)}" rx="${num(w / 2)}" ry="${num(hh / 2)}"${paint('fill', fill)}${st}${op}/>`);
          return true;
        case NodeKind.POLYGON:
          out.push(`<polygon transform="${tf}" points="${num(w / 2)},0 ${num(w)},${num(hh)} 0,${num(hh)}"${paint('fill', fill)}${st}${op}/>`);
          return true;
        case NodeKind.STAR: {
          const pts: string[] = [];
          for (let i = 0; i < 10; i++) {
            const ang = -Math.PI / 2 + (i * Math.PI) / 5;
            const rr = i % 2 === 0 ? 0.5 : 0.2;
            pts.push(`${num(w / 2 + Math.cos(ang) * w * rr)},${num(hh / 2 + Math.sin(ang) * hh * rr)}`);
          }
          out.push(`<polygon transform="${tf}" points="${pts.join(' ')}"${paint('fill', fill)}${st}${op}/>`);
          return true;
        }
        case NodeKind.LINE:
        case NodeKind.ARROW: {
          const sw = strokeW || 1;
          let s = `<line transform="${tf}" x1="0" y1="0" x2="${num(w)}" y2="0"${paint('stroke', strokeColor)} stroke-width="${num(sw)}" stroke-linecap="round"${op}/>`;
          if (kind === NodeKind.ARROW) {
            const a = sw * 4;
            s += `<polyline transform="${tf}" points="${num(w - a)},${num(-a / 2)} ${num(w)},0 ${num(w - a)},${num(a / 2)}" fill="none"${paint('stroke', strokeColor)} stroke-width="${num(sw)}" stroke-linecap="round" stroke-linejoin="round"${op}/>`;
          }
          out.push(s);
          return true;
        }
        case NodeKind.PATH: {
          const pv = doc.pointsView(h)!;
          const pts: string[] = [];
          for (let i = pv.start; i + 1 < pv.end; i += 2) pts.push(`${num(pv.data[i])},${num(pv.data[i + 1])}`);
          out.push(`<polyline transform="${tf}" points="${pts.join(' ')}" fill="none"${paint('stroke', strokeColor)} stroke-width="${num(strokeW || 1)}" stroke-linecap="round" stroke-linejoin="round"${op}/>`);
          return true;
        }
        case NodeKind.TEXT: {
          const tv = doc.textView(h)!;
          let text = doc.text.getString(doc.aux![h]);
          if (text.length > MAX_SVG_TEXT_CHARS) text = text.slice(0, MAX_SVG_TEXT_CHARS) + '\u2026';
          const lh = lineHeightPx(tv.fontSize, tv.lineHeight);
          const lines = wrapLines(text, tv.fontSize, tv.fontWeight, tv.textSizing === 0 ? null : w);
          const anchor = tv.textAlign === TextAlign.CENTER ? 'middle' : tv.textAlign === TextAlign.RIGHT ? 'end' : 'start';
          const ax = tv.textAlign === TextAlign.CENTER ? w / 2 : tv.textAlign === TextAlign.RIGHT ? w : 0;
          // baseline: centre the font's em box in the line box (matches the engine's glyph placement)
          const base = lh / 2 + tv.fontSize * 0.35;
          const spans = lines.map((l, i) => `<tspan x="${num(ax)}" y="${num(base + i * lh)}">${esc(l)}</tspan>`).join('');
          out.push(`<text transform="${tf}" font-family="Inter" font-size="${num(tv.fontSize)}" font-weight="${tv.fontWeight >= 600 ? 700 : 400}" text-anchor="${anchor}"${paint('fill', fill)}${op} xml:space="preserve">${spans}</text>`);
          return true;
        }
      }
      return true;
    });
    while (opened.length) {
      opened.pop();
      out.push('</g>');
    }
  }
  out.push('</svg>');
  return parts.join('');
}

export const docQueries: DocQueries = {
  find: (doc, q, limit, cursor, budget) => find(doc, q, limit, cursor, budget),
  outline: (doc, opts) => outline(doc, opts),
  summary: (doc, topLevelLimit) => summary(doc, topLevelLimit),
  toSvg: (doc, opts) => toSvg(doc, opts),
};

