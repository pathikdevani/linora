// Per-agent state: the API client (PAT), short handles, and the open page as a live collaborator: one
// realtime connection per open file (presence kind 'agent'), the page room, the agent's own undo/redo
// stacks, its create refs, a bounded log of other people's changes (get_changes) and a tiny cache of the
// top sibling key per parent (creates on top need no read). No document replica (ADR 0012).

import {
  OpKind,
  PRESENCE_TOOLS,
  Prop,
  ROOT_ID,
  formatNodeId,
  parseNodeId,
  type ApiResponse,
  type NodeId,
  type Op,
  type PeerState,
  type PresenceUpdate,
  type Rejection,
  type Seq,
} from '@linorahq/shared';
import { decodeBlock, blockRoots } from '@linorahq/doc/inverse';
import { nKeysBetween } from '@linorahq/doc/keys';
import { rejectReasonName, rejectionHint } from '@linorahq/doc/json';
import { ApiClient } from './api.ts';
import { ToolError, noPage } from './errors.ts';
import { Handles } from './handles.ts';
import { RealtimeConnection, type RoomChannel } from '@linorahq/sync-client/connection';
import { IDENTITY, localMatrix, mul, type Box, type Mat } from './geometry.ts';
import { MAX_IDS_PER_CALL, expandIdList } from './ids.ts';
import type { JsonProps, Row } from './convert.ts';

export const MCP_VERSION = '0.1.0';
export const ROOT = formatNodeId(ROOT_ID); // "0:0"
const AGENT_TOOL = PRESENCE_TOOLS.indexOf('agent');
const UNDO_LIMIT = 200;
/** Undo + redo steps of one page keep at most this many bytes (oldest dropped; the newest step always stays). */
export const UNDO_BYTES = 32 * 1024 * 1024;
const CHANGE_LOG_MAX_IDS = 200_000;
const KEY_CACHE_MAX = 4096;
/** create_nodes refs remembered per page (oldest forgotten first). */
export const REFS_MAX = 50_000;
/** Longest ref (characters). */
export const MAX_REF_CHARS = 128;
/** Max ids one OPS message carries before the adapter splits (well under MAX_MESSAGE_BYTES). */
const SPLIT_BYTES = 3 * 1024 * 1024;

/** One undo step: structural ops (create/delete/duplicate) or per-node property values (before/after). */
export interface Txn {
  label: string;
  ids: string[];
  undo?: Op[];
  redo?: Op[];
  sets?: { id: string; before: JsonProps; after: JsonProps }[];
  /** Estimated memory (set when the step is kept). */
  bytes?: number;
}

interface ChangeEntry {
  seq: Seq;
  client: number;
  created: string[];
  changed: string[];
  deleted: string[];
}

export interface SendResult {
  seq: Seq;
  applied: number;
  rejected: { index: number; id?: string; reason: string; hint: string }[];
}

export class OpenPage {
  readonly fileId: string;
  readonly pageId: string;
  name: string;
  readonly conn: RealtimeConnection;
  room: RoomChannel;
  /** Highest seq known to include the agent's writes or anything it has seen. */
  seq: Seq;
  readonly subscribedSeq: Seq;
  readonly undo: Txn[] = [];
  readonly redo: Txn[] = [];
  readonly refs = new Map<string, string>();
  /** parent id -> highest child key seen (upper bound; valid for "insert on top"). */
  readonly topKey = new Map<string, string | null>();
  private readonly changes: ChangeEntry[] = [];
  private changeIds = 0;
  /** Seq after which the change log is complete. */
  logFrom: Seq;
  role: string;
  /** Measured outline cost on this page (sizes default get_outline calls). */
  outlineTokensPerLine = 0;

  constructor(fileId: string, pageId: string, name: string, conn: RealtimeConnection, room: RoomChannel, seq: Seq) {
    this.fileId = fileId;
    this.pageId = pageId;
    this.name = name;
    this.conn = conn;
    this.room = room;
    this.seq = seq;
    this.subscribedSeq = seq;
    this.logFrom = seq;
    this.role = conn.role;
  }

  get clientId(): number {
    return this.conn.clientId;
  }

  onBroadcast(seq: Seq, client: number, ops: Op[]): void {
    if (seq > this.seq) this.seq = seq;
    if (client === this.conn.clientId) return; // own batch replayed in a catch-up tail
    const e: ChangeEntry = { seq, client, created: [], changed: [], deleted: [] };
    for (const op of ops) {
      switch (op.k) {
        case OpKind.CREATE:
          e.created.push(formatNodeId(op.id));
          this.foldKey(formatNodeId(op.parent), op.key);
          break;
        case OpKind.SET: {
          e.changed.push(formatNodeId(op.id));
          for (const pv of op.props) {
            if (pv.p === Prop.PARENT_INDEX && typeof pv.v === 'object' && pv.v !== null && 'key' in (pv.v as object)) {
              const pi = pv.v as { parent: NodeId; key: string };
              this.foldKey(formatNodeId(pi.parent), pi.key);
            }
          }
          break;
        }
        case OpKind.DELETE:
          for (const id of op.ids) e.deleted.push(formatNodeId(id));
          break;
        case OpKind.TRANSFORM:
        case OpKind.SET_GEOMETRY:
          // Bulk geometry (PROTOCOL_VERSION 3): every listed node changed; no structure or keys move.
          for (const id of op.ids) e.changed.push(formatNodeId(id));
          break;
        default:
          break; // a kind this adapter does not know yet: nothing to log
        case OpKind.CREATE_BULK:
        case OpKind.RESTORE: {
          try {
            const { rootParent, nodes } = decodeBlock(op.block);
            const rp = formatNodeId(rootParent);
            for (const n of nodes) {
              if (n.parent === rootParent) {
                e.created.push(formatNodeId(n.id));
                this.foldKey(rp, n.key);
              }
            }
          } catch {
            for (const id of blockRoots(op.block)) e.created.push(formatNodeId(id));
          }
          break;
        }
      }
    }
    this.changes.push(e);
    this.changeIds += e.created.length + e.changed.length + e.deleted.length;
    while (this.changeIds > CHANGE_LOG_MAX_IDS && this.changes.length > 1) {
      const old = this.changes.shift()!;
      this.changeIds -= old.created.length + old.changed.length + old.deleted.length;
      this.logFrom = old.seq;
    }
  }

  /** Others' changes after `since`, or null when the log does not reach back that far. */
  changesSince(since: Seq): { created: string[]; changed: string[]; deleted: string[]; authors: number[] } | null {
    if (since < this.logFrom) return null;
    const created = new Set<string>();
    const changed = new Set<string>();
    const deleted = new Set<string>();
    const authors = new Set<number>();
    for (const e of this.changes) {
      if (e.seq <= since) continue;
      authors.add(e.client);
      for (const id of e.created) created.add(id);
      for (const id of e.changed) if (!created.has(id)) changed.add(id);
      for (const id of e.deleted) {
        deleted.add(id);
        created.delete(id);
        changed.delete(id);
      }
    }
    return { created: [...created], changed: [...changed], deleted: [...deleted], authors: [...authors] };
  }

  foldKey(parent: string, key: string): void {
    if (!this.topKey.has(parent)) return;
    const cur = this.topKey.get(parent);
    if (cur === undefined || cur === null || key > cur) this.topKey.set(parent, key);
  }

  /** Starts tracking a parent's top key (before a read, so broadcasts during the read are folded in). */
  trackParent(parent: string, knownTop: string | null): void {
    if (this.topKey.size >= KEY_CACHE_MAX && !this.topKey.has(parent)) {
      const first = this.topKey.keys().next().value;
      if (first !== undefined) this.topKey.delete(first);
    }
    const cur = this.topKey.get(parent);
    this.topKey.set(parent, cur === undefined || cur === null ? knownTop : knownTop !== null && knownTop > cur ? knownTop : cur);
  }

  /** A new step: on the undo stack, redo cleared. */
  pushUndo(t: Txn): void {
    this.redo.length = 0;
    this.keep('undo', t);
  }

  /** Pushes a step on a stack, then trims both stacks to UNDO_LIMIT steps and UNDO_BYTES (oldest first). */
  keep(stack: 'undo' | 'redo', t: Txn): void {
    t.bytes ??= txnBytes(t);
    this[stack].push(t);
    if (this.undo.length > UNDO_LIMIT) this.undo.shift();
    let bytes = 0;
    for (const s of this.undo) bytes += s.bytes ?? 0;
    for (const s of this.redo) bytes += s.bytes ?? 0;
    while (bytes > UNDO_BYTES && this.undo.length + this.redo.length > 1) {
      // The bottom of the undo stack is the oldest step; then the far end of redo.
      const dropped = (this.undo.length > (stack === 'undo' ? 1 : 0) ? this.undo.shift() : this.redo.shift())!;
      bytes -= dropped.bytes ?? 0;
    }
  }

  /** Remembers a create_nodes ref (the latest REFS_MAX per page). */
  addRef(ref: string, id: string): void {
    this.refs.delete(ref);
    this.refs.set(ref, id);
    if (this.refs.size > REFS_MAX) {
      const oldest = this.refs.keys().next().value;
      if (oldest !== undefined) this.refs.delete(oldest);
    }
  }

  peers(): PeerState[] {
    return [...this.room.peers().values()].filter((p) => p.clientId !== this.conn.clientId);
  }

  close(): void {
    this.room.close();
  }
}

/** Longest wait for the realtime connection plus the page join in open_page (ADR 0604). */
export const DEFAULT_JOIN_TIMEOUT_MS = 15_000;

/** The token's realtime url with its origin replaced (path and query kept), e.g. ws://edge:8080 (ADR 0604). */
export function withRealtimeOrigin(url: string, origin: string): string {
  const u = new URL(url);
  const o = new URL(origin);
  return `${o.protocol}//${o.host}${u.pathname}${u.search}`;
}

/** A url for messages: origin and path, no query or fragment (a scan, not a backtracking regex). */
function shownUrl(url: string): string {
  const q = url.indexOf('?');
  const h = url.indexOf('#');
  const end = q < 0 ? h : h < 0 ? q : Math.min(q, h);
  return end < 0 ? url : url.slice(0, end);
}

class JoinTimeout extends Error {}

/** Resolves like p, or rejects with JoinTimeout at the deadline (the timer never outlives the race). */
async function beforeDeadline<T>(p: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new JoinTimeout()), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([p, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export interface SessionOptions {
  apiUrl: string;
  token: string;
  /** WebSocket origin used instead of the token url's (LINORA_MCP_REALTIME_URL, ADR 0604). */
  realtimeUrl?: string;
  /** open_page's wait for the connection plus the page join (default DEFAULT_JOIN_TIMEOUT_MS). */
  joinTimeoutMs?: number;
  /** Tests: custom connection factory. */
  connectionFactory?: (opts: ConstructorParameters<typeof RealtimeConnection>[0]) => RealtimeConnection;
  /** Tests: custom fetch (e.g. to record every outbound URL). */
  fetch?: typeof fetch;
}

export class AgentSession {
  readonly api: ApiClient;
  readonly handles = new Handles();
  page: OpenPage | null = null;
  private conn: RealtimeConnection | null = null;
  private connFile: string | null = null;
  /** The realtime url last handed to the connection (for join-timeout messages). */
  private realtimeTarget: string | null = null;
  private readonly opts: SessionOptions;
  lastUsed = Date.now();

  constructor(opts: SessionOptions) {
    this.opts = opts;
    this.api = new ApiClient(opts.apiUrl, opts.token, opts.fetch ? { fetch: opts.fetch } : {});
  }

  requirePage(): OpenPage {
    if (!this.page) throw noPage();
    return this.page;
  }

  requireEditor(p: OpenPage): void {
    if (p.conn.role === 'viewer') throw new ToolError('read_only', 'your role on this file is viewer', 'ask a project owner for editor access (and use a PAT with files:write); reading tools still work');
  }

  // ---------------------------------------------------------------- ids

  /** "c:n" or a ref from create_nodes (this page) -> canonical "c:n". */
  nodeId(input: unknown, what = 'id'): string {
    if (typeof input !== 'string') throw new ToolError('bad_args', `${what} must be a string node id like "3:1042"`, 'use ids from get_outline, find_nodes or create_nodes');
    const s = input.trim();
    const id = parseNodeId(s);
    if (id !== null) return formatNodeId(id);
    const ref = this.page?.refs.get(s);
    if (ref) return ref;
    const shown = s.length > 64 ? `${s.slice(0, 64)}...` : s;
    throw new ToolError('bad_args', `${what} ${JSON.stringify(shown)} is not a node id`, `node ids look like "3:1042" (or one of the latest ${REFS_MAX.toLocaleString('en-US')} refs you set in create_nodes on this page)`);
  }

  /** Id list; accepts refs and runs like "5:1-40", within the per-call id budget (ids.ts). */
  nodeIds(list: unknown, what = 'ids', max = MAX_IDS_PER_CALL): string[] {
    return expandIdList(list, (v, w) => this.nodeId(v, w), what, max);
  }

  // ---------------------------------------------------------------- page lifecycle

  async openPage(fileId: string, pageId: string, name: string, headSeq: Seq): Promise<OpenPage> {
    if (this.page && this.page.pageId === pageId && this.page.conn.state !== 'closed') return this.page;
    this.page?.close();
    this.page = null;
    if (this.conn && (this.connFile !== fileId || this.conn.state === 'closed')) {
      this.conn.close();
      this.conn = null;
    }
    if (!this.conn) {
      const api = this.api;
      const factory = this.opts.connectionFactory ?? ((o) => new RealtimeConnection(o));
      this.conn = factory({
        fileId,
        client: { name: 'linora-mcp', kind: 'agent', version: MCP_VERSION },
        getRealtimeToken: async () => {
          try {
            const tok = await api.call('realtimeToken', {}, { body: { fileId } });
            const url = this.opts.realtimeUrl ? withRealtimeOrigin(tok.url, this.opts.realtimeUrl) : tok.url;
            this.realtimeTarget = url;
            return { ...tok, url };
          } catch (err) {
            const e = err as ToolError;
            const status = e.code === 'unauthorized' ? 401 : e.code === 'forbidden' || e.code === 'read_only' ? 403 : e.code === 'not_found' ? 404 : 0;
            throw Object.assign(new Error(e.message), { status });
          }
        },
      });
      this.connFile = fileId;
    }
    const conn = this.conn;
    // Bounded (ADR 0604): an unreachable realtime URL would otherwise retry with backoff forever while the call waits.
    const limitMs = this.opts.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
    const deadline = Date.now() + limitMs;
    try {
      await beforeDeadline(conn.connect(), deadline);
    } catch (err) {
      this.conn = null;
      if (err instanceof JoinTimeout) throw this.joinTimedOut(conn, 'connect', limitMs);
      throw liveError(err);
    }
    let page: OpenPage | null = null;
    const events = {
      broadcast: (seq: Seq, client: number, ops: Op[]) => page?.onBroadcast(seq, client, ops),
      error: (e: { code: string }) => {
        if (e.code === 'snapshot_stale' && page) page.topKey.clear();
      },
    };
    let room: RoomChannel;
    try {
      room = await beforeDeadline(conn.openRoom(pageId, { sinceSeq: headSeq, events }), deadline);
    } catch (err) {
      if (err instanceof JoinTimeout) {
        this.conn = null;
        throw this.joinTimedOut(conn, 'join', limitMs);
      }
      throw liveError(err);
    }
    page = new OpenPage(fileId, pageId, name, conn, room, Math.max(headSeq, room.seq));
    this.page = page;
    room.setPresence({ cursor: null, selection: { mode: 'ids', ids: [] }, tool: AGENT_TOOL });
    return page;
  }

  close(): void {
    this.page?.close();
    this.page = null;
    this.conn?.close();
    this.conn = null;
  }

  /** Stops the connection's retries and explains the timeout to the agent (and the operator). */
  private joinTimedOut(conn: RealtimeConnection, phase: 'connect' | 'join', limitMs: number): ToolError {
    const state = conn.state;
    conn.close();
    const s = Math.round(limitMs / 100) / 10;
    if (phase === 'join') return new ToolError('unavailable', `realtime: connected, but the page did not answer within ${s} s`, 'retry open_page; if it keeps failing, the realtime service is overloaded or restarting');
    const target = this.realtimeTarget ? shownUrl(this.realtimeTarget) : 'the url from POST /v1/realtime/token';
    return new ToolError(
      'unavailable',
      `realtime: no connection to ${target} within ${s} s (state ${state})`,
      'ask the operator: an adapter that cannot reach the browser-facing LINORA_REALTIME_URL (e.g. inside Docker) needs LINORA_MCP_REALTIME_URL set to a reachable origin such as ws://edge:8080; otherwise check that realtime is up, then retry open_page',
    );
  }

  // ---------------------------------------------------------------- reads

  /** Read-your-writes floor for queries. */
  minSeq(p: OpenPage): number {
    return Math.max(p.seq, p.room.seq);
  }

  /**
   * getNodes with paging (`cursor`) until done; rows as objects in pre-order. `max` caps the rows read
   * (throws with `total` when the answer is bigger).
   */
  async readNodes(p: OpenPage, ids: string[], fields: string[], childDepth = 0, max = 50_000): Promise<{ rows: Row[]; seq: Seq; total: number }> {
    const rows: Row[] = [];
    let cursor: string | undefined;
    let seq = 0;
    let total = 0;
    for (let page = 0; page < 1000; page++) {
      const res = (await this.api.call('getNodes', { fileId: p.fileId, pageId: p.pageId }, {
        body: { ids, fields: fields as never, childDepth, minSeq: this.minSeq(p), ...(cursor ? { cursor } : {}) },
      })) as ApiResponse<'getNodes'>;
      seq = res.seq;
      total = res.total;
      if (total > max) throw new ToolError('too_large', `${total} nodes in that selection (limit ${max} per call)`, 'work on smaller parts (e.g. one top-level frame at a time)');
      const cols = res.columns;
      for (const r of res.rows) {
        const o: Row = {};
        for (let i = 0; i < cols.length; i++) o[cols[i]] = r[i];
        rows.push(o);
      }
      if (!res.truncated || !res.nextCursor) break;
      cursor = res.nextCursor;
    }
    if (seq > p.seq) p.seq = seq;
    return { rows, seq, total };
  }

  /** Rows for `ids`; throws not_found listing ids that do not exist. */
  async readExisting(p: OpenPage, ids: string[], fields: string[]): Promise<Map<string, Row>> {
    const want = fields.includes('type') ? fields : ['type', ...fields];
    const { rows } = await this.readNodes(p, ids, ['id', ...want.filter((f) => f !== 'id')]);
    const out = new Map<string, Row>();
    const missing: string[] = [];
    for (const r of rows) {
      if (r.type === null || r.type === undefined) missing.push(String(r.id));
      else out.set(String(r.id), r);
    }
    if (missing.length) throw new ToolError('not_found', `no such node(s): ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ` +${missing.length - 10}` : ''}`, 'they were deleted or never existed; get_changes or find_nodes for current ids');
    return out;
  }

  /**
   * Page-space matrix of each container's coordinate space (what its children's x/y are relative to),
   * by walking ancestors level by level (one getNodes per level).
   */
  async spaces(p: OpenPage, containerIds: Iterable<string>): Promise<Map<string, Mat>> {
    const rowsById = new Map<string, Row>();
    let frontier = [...new Set(containerIds)].filter((id) => id !== ROOT);
    for (let depth = 0; frontier.length && depth < 64; depth++) {
      const { rows } = await this.readNodes(p, frontier, ['id', 'type', 'parent', 'x', 'y', 'width', 'height', 'rotation']);
      const next: string[] = [];
      for (const r of rows) {
        if (r.type === null || r.type === undefined) throw new ToolError('not_found', `no such node ${r.id}`, 'it was deleted; re-read the page');
        rowsById.set(String(r.id), r);
        const parent = r.parent as string | null;
        if (parent && parent !== ROOT && !rowsById.has(parent)) next.push(parent);
      }
      frontier = [...new Set(next)];
    }
    const memo = new Map<string, Mat>([[ROOT, IDENTITY]]);
    const resolve = (id: string): Mat => {
      const m = memo.get(id);
      if (m) return m;
      const r = rowsById.get(id);
      if (!r) return IDENTITY;
      const parentSpace = resolve((r.parent as string | null) ?? ROOT);
      const own = mul(parentSpace, localMatrix(n(r.x), n(r.y), n(r.width), n(r.height), n(r.rotation)));
      memo.set(id, own);
      return own;
    };
    const out = new Map<string, Mat>();
    for (const id of containerIds) out.set(id, resolve(id));
    return out;
  }

  /** Keys of a parent's children in sibling order (key, id). */
  async childKeys(p: OpenPage, parent: string): Promise<{ id: string; key: string }[]> {
    const { rows } = await this.readNodes(p, [parent], ['id', 'type', 'key'], 1, 200_000);
    if (!rows.length || rows[0].type === null) throw new ToolError('not_found', `no such parent ${parent}`, 'use a frame/group id from get_outline or find_nodes (default: page root)');
    const kids = rows.slice(1).map((r) => ({ id: String(r.id), key: String(r.key) }));
    kids.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : cmpId(a.id, b.id)));
    return kids;
  }

  /** Top sibling key under `parent` (cached; one read the first time a parent is used). */
  async topKey(p: OpenPage, parent: string): Promise<string | null> {
    if (p.topKey.has(parent)) return p.topKey.get(parent) ?? null;
    p.trackParent(parent, null);
    try {
      const kids = await this.childKeys(p, parent);
      p.trackParent(parent, kids.length ? kids[kids.length - 1].key : null);
    } catch (err) {
      p.topKey.delete(parent);
      throw err;
    }
    return p.topKey.get(parent) ?? null;
  }

  /** `n` keys above everything under `parent` (and remember the new top). */
  async keysOnTop(p: OpenPage, parent: string, count: number): Promise<string[]> {
    const top = await this.topKey(p, parent);
    const keys = nKeysBetween(top, null, count);
    if (keys.length) p.trackParent(parent, keys[keys.length - 1]);
    return keys;
  }

  // ---------------------------------------------------------------- writes

  /** Sends ops as one batch (split only above the message cap), waits for the ACK(s), maps rejections to hints. */
  async send(p: OpenPage, ops: Op[], describe?: (index: number) => string | undefined): Promise<SendResult> {
    this.requireEditor(p);
    const chunks = splitOps(ops);
    const result: SendResult = { seq: 0, applied: 0, rejected: [] };
    let base = 0;
    for (const chunk of chunks) {
      let ack: { seq: Seq; rejected: Rejection[] };
      try {
        ack = await p.room.send(chunk);
      } catch (err) {
        throw liveError(err);
      }
      if (ack.seq > p.seq) p.seq = ack.seq;
      if (ack.seq > result.seq) result.seq = ack.seq;
      result.applied += chunk.length - ack.rejected.length;
      for (const r of ack.rejected) {
        const op = chunk[r.index];
        result.rejected.push({ index: base + r.index, id: describe?.(base + r.index) ?? opTarget(op), reason: rejectReasonName(r.reason), hint: rejectionHint(r.reason, op) });
      }
      base += chunk.length;
    }
    if (!result.seq) result.seq = p.seq;
    return result;
  }

  /** Shows collaborators where the agent works: cursor at the center of `box`, selection = ids. */
  point(p: OpenPage, ids: string[], box: Box | null): void {
    const u: PresenceUpdate = { tool: AGENT_TOOL };
    const numeric = ids.slice(0, 1000).map((s) => parseNodeId(s)).filter((x): x is number => x !== null);
    u.selection = ids.length > 1000 && box ? { mode: 'bounds', count: ids.length, bounds: box } : { mode: 'ids', ids: numeric };
    if (box) u.cursor = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
    p.room.setPresence(u);
  }
}

function n(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function cmpId(a: string, b: string): number {
  const x = parseNodeId(a) ?? 0;
  const y = parseNodeId(b) ?? 0;
  return x - y;
}

function opTarget(op: Op | undefined): string | undefined {
  if (!op) return undefined;
  if (op.k === OpKind.CREATE || op.k === OpKind.SET) return formatNodeId(op.id);
  if (op.k === OpKind.DELETE) return op.ids.length === 1 ? formatNodeId(op.ids[0]) : undefined;
  return undefined;
}

/** Wire-size estimate of one op (also the memory estimate of undo steps). Shape-based, so new op kinds count too. */
function opBytes(op: Op): number {
  if ('block' in op) return op.block.length + 8;
  if ('props' in op) {
    let b = 16;
    for (const pv of op.props) {
      const v = pv.v;
      b += 4 + (typeof v === 'string' ? v.length * 3 : v instanceof Float32Array ? v.length * 4 : typeof v === 'object' ? 300 : 8);
    }
    return b;
  }
  if ('ids' in op) return 8 + op.ids.length * (op.k === OpKind.DELETE ? 6 : 28);
  return 64;
}

function jsonBytes(j: JsonProps): number {
  let b = 16;
  for (const k in j) {
    const v = j[k];
    b += 16 + k.length + (typeof v === 'string' ? v.length * 2 : Array.isArray(v) ? v.length * 8 + 16 : typeof v === 'object' && v !== null ? 96 : 8);
  }
  return b;
}

/** Rough heap size of an undo step (ops, blocks and before/after values). */
export function txnBytes(t: Txn): number {
  let b = 128 + t.ids.length * 24;
  for (const op of t.undo ?? []) b += opBytes(op);
  for (const op of t.redo ?? []) b += opBytes(op);
  for (const e of t.sets ?? []) b += 64 + jsonBytes(e.before) + jsonBytes(e.after);
  return b;
}

function splitOps(ops: Op[]): Op[][] {
  const out: Op[][] = [];
  let cur: Op[] = [];
  let bytes = 0;
  for (const op of ops) {
    const b = opBytes(op);
    if (cur.length && (bytes + b > SPLIT_BYTES || cur.length >= 50_000)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(op);
    bytes += b;
  }
  if (cur.length) out.push(cur);
  return out;
}

function liveError(err: unknown): ToolError {
  if (err instanceof ToolError) return err;
  const code = (err as { code?: unknown })?.code;
  const message = (err as Error)?.message ?? String(err);
  switch (code) {
    case 'read_only':
      return new ToolError('read_only', 'your role on this file is viewer (or the PAT lacks files:write)', 'ask a project owner for editor access and use a PAT with files:write; reading tools still work');
    case 'unauthorized':
      return new ToolError('unauthorized', message || 'realtime access refused', 'the PAT is invalid, expired or revoked: create a new one');
    case 'forbidden':
    case 'not_found':
    case 'access_revoked':
      return new ToolError('not_found', message || 'file or page not accessible', 'list_files / list_pages for valid ids');
    case 'version_mismatch':
      return new ToolError('version_mismatch', 'server and adapter protocol versions differ', 'update and restart the MCP adapter');
    case 'room_full':
      return new ToolError('unavailable', 'the page has too many collaborators right now', 'retry later');
    default:
      return new ToolError('unavailable', `realtime: ${message}`, 'retry; the adapter reconnects automatically');
  }
}

