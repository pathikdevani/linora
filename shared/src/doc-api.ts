// Contract of the headless document core (packages/doc), implemented once and used by the web
// client (with the render engine), the doc workers (queries, render, compaction) and, through the
// structural index and batch scanner below, the realtime tier's authoritative validation.
// The realtime tier never materialises a DocCore (ADR 0019).
// See docs/architecture/document-core.md and docs/decisions/0003-headless-document-core-soa.md.
//
// Storage rule (ADR 0024): compact structure-of-arrays columns indexed by a dense Handle; no JS
// object or Map entry per node; lazy and interned columns for rarely-set props; text and points in
// arenas. The doc is the single CPU copy of node data: the engine renders from it. Budget: <= 40 B
// per shape node at first integration, <= 32 B with run-length ids (see ADR 0024 tables).

import type { NodeId, PageId, Seq } from './ids.ts';
import type { NodeKind, NodeKindName } from './node-kinds.ts';
import type { Op, PropValue, Rejection, RejectReason, Value } from './ops.ts';
import type { PropId } from './props.ts';
import type { Rect } from './presence.ts';

/**
 * Version of the validation + apply rules. Every peer and every server tier must run the same
 * version (hello is refused otherwise); bump it for any change that could make two builds disagree
 * on whether an op is valid or what it does. Journal rows record it.
 */
export const DOC_RULES_VERSION = 3;

/** Dense index into the doc's columns. Local to one DocCore instance; never sent over the wire. */
export type Handle = number;

/** Bits reported per changed handle in a ChangeSet. */
export const Dirty = {
  GEOMETRY: 1, // x, y, w, h, rotation, points
  STYLE: 2, // fill, stroke, strokeWidth, cornerRadius, opacity
  TEXT: 4, // text, font props
  STRUCTURE: 8, // parent or sibling key changed (paint order)
  NAME: 16,
  VISIBILITY: 32, // visible, locked, clipContent
  LAYOUT: 64, // reserved layout props (64..127)
  OTHER: 128, // ext / unknown props
} as const;

/**
 * NodeColumns.kindFlags layout (ADR 0024): low 5 bits = NodeKind (KIND_MASK; FREE_KIND = unused
 * handle), high 3 bits = NodeFlag. One byte per node.
 */
export const KIND_MASK = 31;
export const NodeFlag = {
  VISIBLE: 32,
  LOCKED: 64,
  CLIP: 128,
} as const;

/** kindFlags & KIND_MASK of a free (unused) handle. */
export const FREE_KIND = 31;

/**
 * Read-only views over the compact node table (ADR 0024). The doc's columns are the render source:
 * the engine derives GPU instances per chunk from these arrays into a small scratch buffer and keeps
 * no CPU copy of primitive data. Layout rules:
 * - Dense hot columns (tree, geometry, kindFlags) are typed arrays indexed by Handle.
 * - Lazy columns are `null` until some node has a non-default value (then allocated for all).
 * - Interned columns hold an index into a small value table (index 0 = the default value). Index
 *   arrays start as Uint16Array and widen to Uint32Array past 65,535 distinct values.
 * - first/last child live in a container table (containers only): use DocCore.firstChild/lastChild.
 * - Ids are not a column (run-length id map); use DocCore.idOf / handleOf.
 * Arrays are replaced on growth: re-read `doc.cols` after every apply/drain, never cache across.
 * Geometry is parent-relative (see props.ts).
 */
export interface NodeColumns {
  readonly capacity: number;
  readonly kindFlags: Uint8Array;
  readonly parent: Int32Array;
  readonly nextSibling: Int32Array;
  readonly prevSibling: Int32Array;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly w: Float32Array;
  readonly h: Float32Array;
  /** Lazy (null = every rotation is 0). */
  readonly rotation: Float32Array | null;
  /** Lazy (null = every opacity is 255). Opacity is stored at 1/255 precision (rules round). */
  readonly opacity: Uint8Array | null;
  /** Interned fill: color = fillTable[fillIdx[h]]. */
  readonly fillIdx: Uint16Array | Uint32Array;
  readonly fillTable: Uint32Array;
  /** Lazy + interned stroke style (index 0 = no stroke): strokeColor[i], strokeWidth[i]. */
  readonly strokeIdx: Uint16Array | Uint32Array | null;
  readonly strokeColor: Uint32Array;
  readonly strokeWidth: Float32Array;
  /** Lazy + interned corner radius (index 0 = 0). */
  readonly radiusIdx: Uint16Array | Uint32Array | null;
  readonly radiusTable: Float32Array;
}

/**
 * Zero-copy view of a text node for glyph generation (no string allocation). The returned object is
 * reused by the doc: valid until the next textView call.
 */
export interface TextView {
  /** UTF-8 arena and the node's byte range in it. */
  bytes: Uint8Array;
  start: number;
  end: number;
  fontSize: number;
  fontWeight: number;
  textAlign: number;
  lineHeight: number;
  textSizing: number;
}

/** Zero-copy view of a path's points (x0, y0, x1, y1, ... relative to the node box). Reused like TextView. */
export interface PointsView {
  data: Float32Array;
  start: number;
  end: number;
}

/** Byte accounting for the memory acceptance tests (allocated capacity, not just used). */
export interface DocMemoryReport {
  total: number;
  /** e.g. tree, geometry, kindFlags, interned, lazy, keys, idMap, text, points, names, ext. */
  byPart: Record<string, number>;
  nodes: number;
}

/**
 * Changes since the previous drain, deduplicated (each handle at most once per list). Deleted
 * handles may be reused by later creates only after the drain that reported them.
 */
export interface ChangeSet {
  created: Int32Array;
  deleted: Int32Array;
  /** Ids of `deleted`, same order (the handle may be reused afterwards). */
  deletedIds: Float64Array;
  changed: Int32Array;
  /** Dirty bits per entry of `changed`. */
  changedBits: Uint8Array;
  /**
   * TRANSFORM ops applied since the last drain, in apply order (always present; [] when none). Each
   * root moved by the parent-space (dx, dy) with its whole subtree. Roots and their descendants are
   * NOT in `changed` on account of a TRANSFORM (only when something else changed them too), so a
   * consumer applies every transform first and then re-derives `changed` from the doc. Roots created
   * in the same window are left out (they are in `created`); a root deleted later in the window may
   * still be listed (its handle is not reused before the drain).
   */
  transforms: ChangeTransform[];
}

export interface ChangeTransform {
  /** Handles of the listed nodes that existed when the TRANSFORM applied. */
  roots: Int32Array;
  /** Parent-space delta added to each root's x/y (map it through the parent's world linear part). */
  dx: number;
  dy: number;
}

export type ApplyOrigin = 'local' | 'sequenced';

export interface ApplyOptions {
  /**
   * local     = optimistic edit (full validation with the same rules the server applies; rejected
   *             ops are not applied and are reported). CREATE ids must be in `client`'s space.
   * sequenced = a server-accepted batch in server order (replicas, doc workers, compactor). The
   *             server already validated it; any op that is still invalid here (defence in depth,
   *             e.g. a replica's pending local writes) is a deterministic no-op, never an exception.
   *             Id ownership and tombstones (FOREIGN_ID) are not checked.
   */
  origin: ApplyOrigin;
  /** Author clientId. */
  client: number;
  /** Return inverse ops (undo). */
  inverse?: boolean;
}

export interface ApplyResult {
  rejected: Rejection[];
  /** Ops that undo the applied ones; apply them as one batch. Null unless opts.inverse. */
  inverse: Op[] | null;
}

/** Text measurement shared by every peer (bundled font metrics, docs/decisions/0014-bundled-font-shared-metrics.md). */
export interface TextMeasurer {
  measure(text: string, fontSize: number, fontWeight: number, lineHeight: number, maxWidth: number | null): { w: number; h: number; lines: number };
}

export interface DocCore {
  readonly pageId: PageId;
  /** Seq of the last sequenced batch reflected in this doc (replicas and server set it after apply). */
  seq: Seq;
  /** Live nodes, including the root. */
  readonly nodeCount: number;
  readonly cols: NodeColumns;

  handleOf(id: NodeId): Handle; // -1 when absent
  idOf(h: Handle): NodeId;
  /** Container table lookups (-1 = none / not a container). */
  firstChild(h: Handle): Handle;
  lastChild(h: Handle): Handle;
  /** Text content/props without allocating (null if not a text node). */
  textView(h: Handle): TextView | null;
  /** Path points without allocating (null if not a path). */
  pointsView(h: Handle): PointsView | null;
  has(id: NodeId): boolean;
  kindOf(id: NodeId): NodeKind | -1;
  parentOf(id: NodeId): NodeId | -1;
  /** Ordered children (allocates; UI/MCP use). */
  children(id: NodeId): NodeId[];
  childCount(id: NodeId): number;
  keyOf(id: NodeId): string;
  /** Prop value, its default when unset, or undefined when the node does not exist. */
  get(id: NodeId, prop: PropId): Value | undefined;
  /** All non-default props (including preserved unknown ones). */
  getAll(id: NodeId): PropValue[];
  /** A fractional key strictly between two adjacent children of `parent` (null = edge). */
  keyBetween(parent: NodeId, before: NodeId | null, after: NodeId | null): string;
  /** Axis-aligned bounds of the (rotated) node; groups/pages = union of children. */
  bounds(id: NodeId, space: 'parent' | 'page'): Rect | null;
  /** Pre-order (= paint order). Return false from `visit` to skip the subtree. */
  forEachPreorder(root: NodeId, visit: (h: Handle, depth: number) => boolean | void): void;

  /** Validates and applies ops in order; never throws on bad input. */
  apply(ops: readonly Op[], opts: ApplyOptions): ApplyResult;
  drainChanges(): ChangeSet;

  /**
   * Canonical, uncompressed snapshot bytes (persistence.md#snapshot-format): nodes in pre-order,
   * props in id order, so two replicas at the same seq produce byte-identical output.
   */
  encodeSnapshot(): Uint8Array;
  /** Structure section for the realtime tier's structural index (ids sorted, parent slots, kinds). */
  encodeStructure(): Uint8Array;
  /** Allocated bytes held (columns + side tables + arenas). */
  bytes(): number;
  memoryReport(): DocMemoryReport;
  /** CREATE_BULK block for the given subtrees, re-rooted under `parent` with fresh ids (copy/paste, duplicate). */
  encodeSubtrees(roots: readonly NodeId[], target: { parent: NodeId; afterKey: string | null; newId: () => NodeId; dx: number; dy: number }): Uint8Array;
}

export interface DocFactory {
  /** Empty page document containing only the root. */
  create(pageId: PageId): DocCore;
  decodeSnapshot(pageId: PageId, bytes: Uint8Array): DocCore;
}

// ---------------------------------------------------------------- queries (MCP, server, UI search)

export interface FindQuery {
  /** Case-insensitive substring of the layer name. */
  name?: string;
  /** JavaScript regex source, matched against the name. */
  nameRegex?: string;
  kinds?: NodeKind[];
  /** Case-insensitive substring of text content. */
  text?: string;
  /** Page-space region. */
  region?: Rect & { mode: 'intersects' | 'contains' };
  /** Only descendants of this node (default: whole page). */
  within?: NodeId;
  /** Max depth below `within` (1 = direct children). */
  maxDepth?: number;
  visibleOnly?: boolean;
}

export interface FindResult {
  ids: NodeId[];
  /** Matches in the whole scope; a lower bound (matches scanned so far) when `truncated`. */
  total: number;
  /** Resumes the scan (same query): the next page, or the rest of a truncated scan. */
  nextCursor: string | null;
  /**
   * The budget ran out before the walk finished: `nextCursor` resumes the scan where it stopped
   * (it may come with fewer than `limit` ids, even none). Resuming never re-tests scanned nodes.
   */
  truncated: boolean;
}

/**
 * Work budget for one find call (SR-01: shared doc workers must bound every request). Both are
 * optional; without a budget the walk runs to the end.
 */
export interface FindBudget {
  /** Wall-clock budget in ms, checked every few nodes and after every regex test. */
  timeMs?: number;
  /** Max nodes visited past the resume point (deterministic cap). */
  maxNodes?: number;
}

export interface OutlineOptions {
  root?: NodeId;
  /** Levels below root to expand. */
  depth: number;
  /** Budget of entries; deeper/later children are summarised instead of listed. */
  maxNodes: number;
  cursor?: string;
}

export interface OutlineEntry {
  id: NodeId;
  kind: NodeKind;
  name: string;
  depth: number;
  /** Page space. */
  bounds: Rect;
  childCount: number;
  /** Children not listed because of depth/budget, by kind. */
  hidden?: Partial<Record<NodeKindName, number>>;
}

export interface PageSummary {
  seq: Seq;
  nodeCount: number;
  bounds: Rect | null;
  countsByKind: Partial<Record<NodeKindName, number>>;
  /** Children of the root (frames/screens first), capped. */
  topLevel: OutlineEntry[];
  topLevelTotal: number;
}

export interface SvgOptions {
  ids?: NodeId[];
  region?: Rect;
  scale?: number;
  background?: number;
  /** Cap on output characters (default 32 * 1024 * 1024). */
  maxChars?: number;
  /** Build-time budget in ms (default unlimited). */
  timeMs?: number;
}

export interface DocQueries {
  /**
   * nameRegex runs only on V8's linear-time engine (flag 'l'; needs --enable-experimental-regexp-engine)
   * against the first 256 UTF-16 units of each name; a pattern it cannot compile throws QueryError
   * (packages/doc) with field 'nameRegex'. Never a backtracking regex on user input (SR-01).
   */
  find(doc: DocCore, q: FindQuery, limit: number, cursor?: string, budget?: FindBudget): FindResult;
  outline(doc: DocCore, opts: OutlineOptions): { entries: OutlineEntry[]; nextCursor: string | null };
  summary(doc: DocCore, topLevelLimit: number): PageSummary;
  /**
   * SVG of nodes or a page region (export, MCP render via resvg). Output is bounded (SR-08): at most
   * `maxChars` characters (default 32 Mi) and `timeMs` of build time, else it throws QueryError with
   * field 'region' before building more; text is capped per node; XML-illegal characters become
   * U+FFFD (SR-15).
   */
  toSvg(doc: DocCore, opts: SvgOptions): string;
}

// ---------------------------------------------------------------- realtime-tier validation

/**
 * Reusable, preallocated result of scanning one OPS payload in place (no Op objects). Arrays have
 * at least `count` (per op) or `extraCount` (per DELETE id / CREATE_BULK or RESTORE node) valid entries and
 * grow only when a bigger batch arrives.
 */
export interface BatchScan {
  /** Author clientId given to scanBatch (StructIndex checks RESTORE's foreign ids against tombstones). */
  client: number;
  count: number;
  /** OpKind per op. */
  opKind: Uint8Array;
  /** 0 = passed stateless checks, else RejectReason. */
  verdict: Uint8Array;
  /** Byte range of each op in the payload (accepted ops are re-framed by slicing, never re-encoded). */
  offset: Uint32Array;
  length: Uint32Array;
  /** CREATE/SET target id. */
  id: Float64Array;
  /** CREATE kind. */
  nodeKind: Uint8Array;
  /** CREATE parent, or SET's new PARENT_INDEX parent; -1 when absent. */
  parent: Float64Array;
  /** AND of PROP_INFO kind masks of every known prop written (applicability check needs the node kind). */
  allowedKinds: Uint16Array;
  /**
   * DELETE / TRANSFORM / SET_GEOMETRY ids and CREATE_BULK / RESTORE nodes: entries extraStart[op] ..
   * extraStart[op] + extraLen[op]. extraParent and extraKind are set only for block nodes.
   */
  extraStart: Uint32Array;
  extraLen: Uint32Array;
  extraCount: number;
  extraId: Float64Array;
  /** CREATE_BULK/RESTORE: parent id (resolved from the block's parent refs); DELETE: unused. */
  extraParent: Float64Array;
  extraKind: Uint8Array;
}

/**
 * Stateless validation of an OPS payload, zero-copy over `bytes` (gateway hot path, target
 * < 300 ns per simple op): framing, op kinds, varint bounds, prop ids, value types vs PROP_INFO,
 * finite numbers and ranges, string/blob/key sizes, UTF-8, key syntax, CREATE id ownership
 * (`clientOf(id) === client`), ROOT immutability, limits. Malformed framing returns
 * { ok: false } (protocol error for the whole message); per-op problems go into scan.verdict.
 */
export type ScanBatch = (bytes: Uint8Array, start: number, end: number, client: number, scan: BatchScan) => { ok: true } | { ok: false; reason: RejectReason; at: number };

/**
 * Per-room structural index held by the realtime room owner while the room is being edited:
 * 14 bytes per node (id f64 sorted, parent slot i32, kind u8, flags u8) plus a small delta table
 * for nodes created since load. No properties. Loaded from the snapshot's structure section plus
 * the journal tail; evicted when idle (ADR 0019).
 */
export interface StructIndex {
  readonly nodeCount: number;
  readonly bytes: number;
  /**
   * Structural checks for ops whose verdict is still 0, in order, applying each accepted op's
   * structural effect so later ops in the batch see it: node exists, unique id, parent exists and
   * can contain, no cycle, prop kinds applicable, not ROOT, node-count limit. Writes verdicts.
   */
  check(scan: BatchScan): void;
  /** Replay the structural effect of an already-accepted batch (journal tail on load). */
  replay(scan: BatchScan): void;
}

export interface StructIndexFactory {
  fromStructure(bytes: Uint8Array): StructIndex;
  empty(): StructIndex;
}
