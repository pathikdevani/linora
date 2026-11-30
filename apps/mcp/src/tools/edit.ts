// Editing: create_nodes, update_nodes, delete_nodes, transform_nodes, arrange_nodes, duplicate_nodes,
// set_selection, undo, redo. Each tool call is one batch over the agent's realtime connection (split only
// above the 4 MiB message cap), returns after the server ACK, and pushes one undo step built from inverse
// ops (ADR 0008). Ops are built without a replica: the adapter reads what it needs (sibling keys,
// geometry, subtrees) and uses @linorahq/doc pure helpers (ADR 0012).

import {
  NodeKind,
  OpKind,
  PROP_INFO,
  TextSizing,
  colorToHex,
  formatNodeId,
  hexToColor,
  isContainerKind,
  isLineKind,
  kindFromName,
  parseNodeId,
  propByName,
  CREATABLE_TYPES,
  type KnownPropId,
  type NodeId,
  type Op,
} from '@linorahq/shared';
import { propsFromJson } from '@linorahq/doc/json';
import { createBulk, type BlockNode } from '@linorahq/doc/inverse';
import { keyBetween, nKeysBetween } from '@linorahq/doc/keys';
import { ToolError, badArgs, suggest } from '../errors.ts';
import { creationDefaults, rowToJsonProps, toJsonProps, type JsonProps, type Row } from '../convert.ts';
import { aabb, apply, invert, lineEndpoints, lineFromEndpoints, localMatrix, mul, normRad, rotationOf, union, degToRad, IDENTITY, type Box, type Mat } from '../geometry.ts';
import { fmtBounds, fmtIds } from '../format.ts';
import { MAX_REF_CHARS, ROOT, type AgentSession, type OpenPage, type SendResult, type Txn } from '../session.ts';
import { fmtRejected, num, str, type Args, type ToolOutput } from './common.ts';

const MAX_CREATE = 10_000;
/** Largest subtree read for undo (delete) or copy (duplicate) in one call. */
const MAX_SUBTREE = 50_000;
const BLOCK_BYTES = 2.5 * 1024 * 1024;
const ALL_FIELDS = ['all'];

function nid(s: string): NodeId {
  return parseNodeId(s)!;
}
function n(v: unknown, d = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}
function boundsOf(r: Row | undefined): Box | null {
  const b = r?.bounds as number[] | null | undefined;
  return b && b.length === 4 ? { x: b[0], y: b[1], w: b[2], h: b[3] } : null;
}

function editText(head: string, r: SendResult, extra = ''): string {
  return `seq ${r.seq} · ${head}${extra}${fmtRejected(r.rejected)}`;
}

function editResult(p: OpenPage, r: SendResult, more: Record<string, unknown> = {}): Record<string, unknown> {
  return { pageId: p.pageId, seq: r.seq, applied: r.applied, rejected: r.rejected, ...more };
}

/** Default JSON value of a prop (used as the "before" of props a row reports as null). */
function defaultJson(name: string): unknown {
  const info = propByName(name);
  if (!info) return null;
  const d = PROP_INFO[info.id as KnownPropId].default;
  if (info.name === 'fill' || info.name === 'stroke') return colorToHex(0);
  return d;
}

function before(row: Row, json: JsonProps): JsonProps {
  const out: JsonProps = {};
  for (const k of Object.keys(json)) {
    if (k === 'parent') out.parent = { parent: row.parent, key: row.key };
    else out[k] = row[k] === null || row[k] === undefined ? defaultJson(k) : row[k];
  }
  return out;
}

function setOp(id: string, json: JsonProps): Op {
  return { k: OpKind.SET, id: nid(id), props: propsFromJson(json) };
}

/** Pushes the undo step for SET-style edits (before/after per node, so undo can skip others' changes). */
function pushSetTxn(p: OpenPage, label: string, entries: { id: string; after: JsonProps; before: JsonProps }[], r: SendResult) {
  const rejected = new Set(r.rejected.map((x) => x.index));
  const ok = entries.filter((_, i) => !rejected.has(i));
  if (!ok.length) return;
  p.pushUndo({ label, sets: ok, ids: ok.map((e) => e.id) });
}

// ---------------------------------------------------------------- create_nodes

interface SpecNode {
  id: string;
  kind: NodeKind;
  ref?: string;
  props: JsonProps;
  children: SpecNode[];
  path: string;
}

function parseSpecs(s: AgentSession, specs: unknown[], basePath: string, problems: string[], refs: Map<string, string>, counter: { n: number }, depth = 0): SpecNode[] {
  const out: SpecNode[] = [];
  specs.forEach((raw, i) => {
    const path = `${basePath}[${i}]`;
    if (counter.n > MAX_CREATE) return;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      problems.push(`${path}: expected a node object {type, ...}`);
      return;
    }
    const spec = raw as Record<string, unknown>;
    const kind = typeof spec.type === 'string' ? kindFromName(spec.type) : undefined;
    if (spec.type === undefined) {
      problems.push(`${path}.type: required (one of ${CREATABLE_TYPES.join(', ')})`);
      return;
    }
    if (kind === undefined || !(CREATABLE_TYPES as readonly string[]).includes(String(spec.type))) {
      problems.push(`${path}.type: "${String(spec.type)}" is not one of ${CREATABLE_TYPES.join(', ')}${suggest(String(spec.type), CREATABLE_TYPES)}`);
      return;
    }
    if (spec.ref !== undefined && typeof spec.ref !== 'string') problems.push(`${path}.ref: must be a string`);
    else if (typeof spec.ref === 'string' && spec.ref.length > MAX_REF_CHARS) problems.push(`${path}.ref: at most ${MAX_REF_CHARS} characters (a short label like "card-3")`);
    if (spec.children !== undefined && !Array.isArray(spec.children)) problems.push(`${path}.children: must be an array of node specs`);
    counter.n++;
    const props = { ...creationDefaults(kind), ...toJsonProps(spec, kind, path, problems) };
    if (spec.stroke !== undefined && spec.fill === undefined && (kind === NodeKind.RECT || kind === NodeKind.ELLIPSE || kind === NodeKind.POLYGON || kind === NodeKind.STAR)) delete props.fill;
    if (props.width === undefined && kind !== NodeKind.TEXT && kind !== NodeKind.GROUP && kind !== NodeKind.PATH) props.width = 100;
    if (props.height === undefined && kind !== NodeKind.TEXT && kind !== NodeKind.GROUP && kind !== NodeKind.PATH && !isLineKind(kind)) props.height = 100;
    if (kind === NodeKind.PATH && props.points === undefined) problems.push(`${path}: path needs points [[x, y], ...]`);
    const node: SpecNode = { id: '', kind, props, children: [], path };
    if (typeof spec.ref === 'string' && spec.ref) {
      if (refs.has(spec.ref)) problems.push(`${path}.ref: "${spec.ref}" is used twice; refs must be unique`);
      refs.set(spec.ref, path);
      node.ref = spec.ref;
      // Unnamed nodes take their ref as layer name, so outlines and the layers panel read well.
      if (props.name === undefined) props.name = spec.ref;
    }
    const kids = spec.children;
    if (Array.isArray(kids) && kids.length) {
      if (!isContainerKind(kind)) problems.push(`${path}.children: only frame and group take children (this is ${spec.type}); make it a frame or move the children next to it`);
      else if (depth > 60) problems.push(`${path}.children: nesting deeper than 60 levels`);
      else node.children = parseSpecs(s, kids, `${path}.children`, problems, refs, counter, depth + 1);
    }
    if (kind === NodeKind.GROUP && props.width === undefined && node.children.length) {
      // Group box = extent of its children (its rotation center); children stay relative to the group origin.
      let w = 0;
      let h = 0;
      for (const c of node.children) {
        w = Math.max(w, n(c.props.x) + n(c.props.width));
        h = Math.max(h, n(c.props.y) + n(c.props.height));
      }
      props.width = w;
      props.height = h;
    }
    out.push(node);
  });
  return out;
}

function nodeBytes(nd: SpecNode): number {
  let b = 24;
  for (const v of Object.values(nd.props)) b += typeof v === 'string' ? v.length * 3 + 4 : Array.isArray(v) ? v.length * 4 + 4 : 8;
  for (const c of nd.children) b += nodeBytes(c);
  return b;
}

/** Pre-order block nodes of a subtree, ids and child keys assigned. */
function flatten(nd: SpecNode, parent: NodeId, key: string, out: BlockNode[]) {
  out.push({ id: nid(nd.id), kind: nd.kind, parent, key, props: propsFromJson(nd.props) });
  const keys = nd.children.length ? nKeysBetween(null, null, nd.children.length) : [];
  nd.children.forEach((c, i) => flatten(c, nid(nd.id), keys[i], out));
}

/** CREATE_BULK ops for roots under `parent`, packed into blocks under BLOCK_BYTES (big subtrees split by level). */
function buildBlocks(parent: NodeId, roots: SpecNode[], keys: string[]): Op[] {
  const ops: Op[] = [];
  let cur: BlockNode[] = [];
  let bytes = 0;
  const flush = () => {
    if (cur.length) ops.push(createBulk(parent, cur));
    cur = [];
    bytes = 0;
  };
  roots.forEach((r, i) => {
    const b = nodeBytes(r);
    if (b > BLOCK_BYTES) {
      flush();
      // The root alone, then its children as their own blocks under it.
      ops.push(createBulk(parent, [{ id: nid(r.id), kind: r.kind, parent, key: keys[i], props: propsFromJson(r.props) }]));
      if (r.children.length) ops.push(...buildBlocks(nid(r.id), r.children, nKeysBetween(null, null, r.children.length)));
      return;
    }
    if (bytes + b > BLOCK_BYTES) flush();
    flatten(r, parent, keys[i], cur);
    bytes += b;
  });
  flush();
  return ops;
}

function assignIds(p: OpenPage, nodes: SpecNode[], all: string[]) {
  for (const nd of nodes) {
    nd.id = formatNodeId(p.conn.newId());
    all.push(nd.id);
    assignIds(p, nd.children, all);
  }
}

function localBox(nd: SpecNode): { m: Mat; w: number; h: number } {
  const w = n(nd.props.width);
  const h = n(nd.props.height);
  return { m: localMatrix(n(nd.props.x), n(nd.props.y), w, h, n(nd.props.rotation)), w, h };
}

/** Keys for `count` new siblings above `afterId` (or on top). */
async function placementKeys(s: AgentSession, p: OpenPage, parent: string, afterId: string | undefined, count: number): Promise<string[]> {
  if (!afterId) return s.keysOnTop(p, parent, count);
  const kids = await s.childKeys(p, parent);
  const i = kids.findIndex((k) => k.id === afterId);
  if (i < 0) throw new ToolError('bad_args', `afterId ${afterId} is not a child of ${parent === ROOT ? 'the page root' : parent}`, 'pass the parentId that contains it, or omit afterId to add on top');
  const below = kids[i].key;
  let above: string | null = null;
  for (let j = i + 1; j < kids.length; j++) if (kids[j].key > below) {
    above = kids[j].key;
    break;
  }
  const keys = nKeysBetween(below, above, count);
  if (above === null) p.trackParent(parent, keys[keys.length - 1]);
  return keys;
}

export async function createNodes(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  s.requireEditor(p);
  const parent = str(a.parentId) ? s.nodeId(a.parentId, 'parentId') : ROOT;
  const afterId = str(a.afterId) ? s.nodeId(a.afterId, 'afterId') : undefined;
  const specs = a.nodes;
  if (!Array.isArray(specs) || !specs.length) throw badArgs(['nodes: needs at least one node spec {type, ...}']);
  const problems: string[] = [];
  const refPaths = new Map<string, string>();
  const counter = { n: 0 };
  const roots = parseSpecs(s, specs, 'nodes', problems, refPaths, counter);
  if (counter.n > MAX_CREATE) throw badArgs([`nodes: ${counter.n}+ nodes; at most ${MAX_CREATE} per call`], 'split the tree into several create_nodes calls (create the outer frame first, then fill it with parentId)');
  if (problems.length) throw badArgs(problems, 'nothing was created; fix these and call again');

  const keys = await placementKeys(s, p, parent, afterId, roots.length);
  const allIds: string[] = [];
  assignIds(p, roots, allIds);
  const ops = buildBlocks(nid(parent), roots, keys);

  // Where the new nodes land on the page (cursor + compact bounds in the result).
  let space: Mat | null = IDENTITY;
  if (parent !== ROOT) space = (await s.spaces(p, [parent]).catch(() => null))?.get(parent) ?? null;
  const topBounds = roots.map((r) => {
    if (!space) return null;
    const lb = localBox(r);
    return aabb(mul(space, lb.m), lb.w, lb.h);
  });
  const all = union(topBounds.filter((b): b is Box => b !== null));
  s.point(p, roots.map((r) => r.id), all);

  const res = await s.send(p, ops, () => 'nodes (bulk)');
  const rejectedIdx = new Set(res.rejected.map((r) => r.index));
  const acceptedOps = ops.filter((_, i) => !rejectedIdx.has(i));
  if (acceptedOps.length) {
    const rootIds = roots.map((r) => nid(r.id));
    p.pushUndo({
      label: `Create ${allIds.length} node${allIds.length === 1 ? '' : 's'}`,
      undo: [{ k: OpKind.DELETE, ids: [...rootIds].sort((x, y) => x - y) }],
      redo: acceptedOps.map((op) => ({ k: OpKind.RESTORE, block: (op as { block: Uint8Array }).block })),
      ids: roots.map((r) => r.id),
    });
  }
  const refs: Record<string, string> = {};
  const walk = (list: SpecNode[]) => {
    for (const nd of list) {
      if (nd.ref) {
        refs[nd.ref] = nd.id;
        p.addRef(nd.ref, nd.id);
      }
      walk(nd.children);
    }
  };
  if (acceptedOps.length) walk(roots);
  const mode = a.returnIds === 'all' || a.returnIds === 'none' ? a.returnIds : 'refs';
  const lines: string[] = [];
  const ok = acceptedOps.length > 0;
  if (ok && mode !== 'none') {
    const refList = Object.entries(refs);
    if (refList.length) lines.push(`refs ${refList.slice(0, 200).map(([k, v]) => `${k}=${v}`).join(' ')}${refList.length > 200 ? ` +${refList.length - 200}` : ''}`);
    if (mode === 'all') lines.push(`ids ${fmtIds(allIds, 100_000)}`);
    const shown = roots.slice(0, 50).map((r, i) => `${r.id} ${fmtBounds(topBounds[i])}`);
    lines.push(`top id bounds\n${shown.join('\n')}${roots.length > 50 ? `\n+${roots.length - 50} more: ${fmtIds(roots.slice(50).map((r) => r.id))}` : ''}`);
  }
  const head = ok ? `created ${allIds.length} (${roots.length} top-level)` : 'nothing created';
  return {
    text: editText(head, res, lines.length ? '\n' + lines.join('\n') : ''),
    structured: editResult(p, res, { refs, ids: mode === 'all' ? allIds : roots.map((r) => r.id) }),
  };
}

// ---------------------------------------------------------------- update_nodes

const LINE_FIELDS = ['x', 'y', 'width', 'rotation'];
const TEXT_FIELDS = ['text', 'fontSize', 'fontWeight', 'lineHeight', 'textSizing', 'width', 'height'];

export async function updateNodes(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  s.requireEditor(p);
  const updates = a.updates;
  if (!Array.isArray(updates) || !updates.length) throw badArgs(['updates: needs at least one {id, ...props}']);
  const ids = updates.map((u, i) => s.nodeId((u as Args)?.id, `updates[${i}].id`));
  const fields = new Set(['id', 'type', 'bounds', 'parent', 'key']);
  for (const u of updates as Args[]) {
    for (const k of Object.keys(u)) {
      if (k === 'id') continue;
      if (k === 'x1' || k === 'y1' || k === 'x2' || k === 'y2') LINE_FIELDS.forEach((f) => fields.add(f));
      else if (k === 'points') ['points', 'x', 'y'].forEach((f) => fields.add(f));
      else if (propByName(k)) fields.add(k);
    }
    if (TEXT_FIELDS.some((f) => u[f] !== undefined)) TEXT_FIELDS.forEach((f) => fields.add(f));
  }
  const rows = await s.readExisting(p, [...new Set(ids)], [...fields]);
  const problems: string[] = [];
  const entries: { id: string; after: JsonProps; before: JsonProps }[] = [];
  (updates as Args[]).forEach((u, i) => {
    const row = rows.get(ids[i])!;
    const kind = kindFromName(String(row.type))!;
    const json = toJsonProps(u, kind, `updates[${i}]`, problems, row);
    if (!Object.keys(json).length) return;
    entries.push({ id: ids[i], after: json, before: before(row, json) });
  });
  if (problems.length) throw badArgs(problems, 'nothing was changed; fix these and call again');
  if (!entries.length) throw badArgs(['updates: no properties to change']);
  const ops = entries.map((e) => setOp(e.id, e.after));
  s.point(p, entries.map((e) => e.id), union(entries.map((e) => boundsOf(rows.get(e.id))).filter((b): b is Box => b !== null)));
  const res = await s.send(p, ops, (i) => entries[i]?.id);
  pushSetTxn(p, `Update ${entries.length}`, entries, res);
  return { text: editText(`updated ${res.applied}`, res), structured: editResult(p, res) };
}

// ---------------------------------------------------------------- delete_nodes

interface Subtree {
  root: Row;
  rows: Row[];
}

/** Reads full subtrees (all fields, pre-order) and splits them per root (nested requested ids folded in). */
async function readSubtrees(s: AgentSession, p: OpenPage, ids: string[]): Promise<{ trees: Subtree[]; missing: string[]; seq: number }> {
  const { rows, seq } = await s.readNodes(p, ids, ALL_FIELDS, 64, MAX_SUBTREE);
  const trees: Subtree[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  let cur: Subtree | null = null;
  let curIds = new Set<string>();
  const depth = new Map<string, number>();
  for (const r of rows) {
    const id = String(r.id);
    if (r.type === null || r.type === undefined) {
      missing.push(id);
      cur = null;
      continue;
    }
    if (seen.has(id)) continue;
    const parent = r.parent as string | null;
    if (cur && parent !== null && curIds.has(parent)) {
      cur.rows.push(r);
      curIds.add(id);
      const d = (depth.get(parent) ?? 0) + 1;
      depth.set(id, d);
      if (d >= 64 && n(r.childCount) > 0) throw new ToolError('too_large', `subtree of ${cur.root.id} is deeper than 64 levels`, 'work on its inner parts separately');
    } else {
      cur = { root: r, rows: [r] };
      curIds = new Set([id]);
      depth.set(id, 0);
      trees.push(cur);
    }
    seen.add(id);
  }
  return { trees, missing, seq };
}

function blockNodesOf(tree: Subtree, remap?: Map<string, NodeId>, rootParent?: NodeId, rootKey?: string, rootProps?: JsonProps): BlockNode[] {
  return tree.rows.map((r, i) => {
    const id = String(r.id);
    const json = rowToJsonProps(r);
    if (i === 0 && rootProps) Object.assign(json, rootProps);
    return {
      id: remap ? remap.get(id)! : nid(id),
      kind: kindFromName(String(r.type))!,
      parent: i === 0 && rootParent !== undefined ? rootParent : remap ? remap.get(String(r.parent))! : nid(String(r.parent)),
      key: i === 0 && rootKey !== undefined ? rootKey : String(r.key),
      props: propsFromJson(json),
    };
  });
}

export async function deleteNodes(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  s.requireEditor(p);
  const ids = s.nodeIds(a.ids);
  if (ids.includes(ROOT)) throw new ToolError('bad_args', 'the page root (0:0) cannot be deleted', 'delete its children: get_outline lists them');
  const { trees, missing } = await readSubtrees(s, p, ids);
  if (!trees.length) throw new ToolError('not_found', `no such node(s): ${missing.slice(0, 10).join(', ')}`, 'they were already deleted; get_changes shows recent deletions');
  const rootIds = trees.map((t) => nid(String(t.root.id))).sort((x, y) => x - y);
  const inside = trees.reduce((acc, t) => acc + t.rows.length - 1, 0);
  // Undo: RESTORE per original parent (pre-order blocks with original ids, keys and props).
  const byParent = new Map<string, Subtree[]>();
  for (const t of trees) {
    const k = String(t.root.parent);
    const list = byParent.get(k) ?? [];
    list.push(t);
    byParent.set(k, list);
  }
  const restores: Op[] = [];
  for (const [parent, list] of byParent) {
    const nodes = list.flatMap((t) => blockNodesOf(t));
    const op = createBulk(nid(parent), nodes);
    restores.push({ k: OpKind.RESTORE, block: op.block });
  }
  s.point(p, [], union(trees.map((t) => boundsOf(t.root)).filter((b): b is Box => b !== null)));
  const del: Op = { k: OpKind.DELETE, ids: rootIds };
  const res = await s.send(p, [del]);
  if (res.applied) p.pushUndo({ label: `Delete ${trees.length}`, undo: restores, redo: [del], ids: rootIds.map(formatNodeId) });
  const extra = missing.length ? `\nalready gone: ${fmtIds(missing)}` : '';
  return { text: editText(`deleted ${res.applied ? trees.length : 0}${inside ? ` (+${inside} inside)` : ''}`, res, extra), structured: editResult(p, res, { ids: rootIds.map(formatNodeId) }) };
}

// ---------------------------------------------------------------- transform_nodes

const ANCHORS: Record<string, [number, number]> = {
  'top-left': [0, 0], top: [0.5, 0], 'top-right': [1, 0], left: [0, 0.5], center: [0.5, 0.5], right: [1, 0.5], 'bottom-left': [0, 1], bottom: [0.5, 1], 'bottom-right': [1, 1],
};
const GEOM_FIELDS = ['id', 'type', 'parent', 'x', 'y', 'width', 'height', 'rotation', 'bounds', 'points', 'textSizing'];

export async function transformNodes(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  s.requireEditor(p);
  const ids = s.nodeIds(a.ids);
  const t = a.translate as { dx: number; dy: number } | undefined;
  const mv = a.moveTo as { x: number; y: number } | undefined;
  const sc = a.scale as { sx: number; sy: number; anchor?: string } | undefined;
  const rot = num(a.rotate);
  if (!t && !mv && !sc && rot === undefined) throw badArgs(['give translate, moveTo, scale and/or rotate']);
  if (t && mv) throw badArgs(['use translate or moveTo, not both']);
  if (ids.includes(ROOT)) throw new ToolError('bad_args', 'the page root cannot be transformed', 'transform its children');
  let rows = await s.readExisting(p, ids, GEOM_FIELDS);
  // Scaling a group scales its content (like Figma); frames resize their own box.
  let targets = ids;
  if (sc && ids.some((id) => rows.get(id)!.type === 'group')) {
    const groups = ids.filter((id) => rows.get(id)!.type === 'group');
    const { rows: sub } = await s.readNodes(p, groups, GEOM_FIELDS, 64, MAX_SUBTREE);
    rows = new Map(rows);
    const extra: string[] = [];
    const asked = new Set(ids);
    for (const r of sub) {
      const id = String(r.id);
      if (r.type === null) continue;
      if (!rows.has(id)) rows.set(id, r);
      if (r.type !== 'group' && !asked.has(id)) {
        asked.add(id);
        extra.push(id);
      }
    }
    targets = [...ids.filter((id) => rows.get(id)!.type !== 'group'), ...extra];
  }
  const spaces = await s.spaces(p, new Set(targets.map((id) => String(rows.get(id)!.parent ?? ROOT))));
  const group = union(ids.map((id) => boundsOf(rows.get(id))).filter((b): b is Box => b !== null));
  if (!group) throw new ToolError('not_found', 'the nodes have no bounds', 're-read the page');
  const [fx, fy] = ANCHORS[sc?.anchor ?? 'top-left'] ?? [0, 0];
  const A = { x: group.x + fx * group.w, y: group.y + fy * group.h };
  const sx = sc?.sx ?? 1;
  const sy = sc?.sy ?? 1;
  // Group translation after scaling.
  const scaledGroup = { x: A.x + (group.x - A.x) * sx, y: A.y + (group.y - A.y) * sy };
  if (sx < 0) scaledGroup.x -= Math.abs(group.w * sx);
  if (sy < 0) scaledGroup.y -= Math.abs(group.h * sy);
  const dx = mv ? mv.x - scaledGroup.x : (t?.dx ?? 0);
  const dy = mv ? mv.y - scaledGroup.y : (t?.dy ?? 0);
  const dr = rot === undefined ? 0 : degToRad(rot);
  const mapPt = (x: number, y: number): [number, number] => [A.x + (x - A.x) * sx + dx, A.y + (y - A.y) * sy + dy];

  const entries: { id: string; after: JsonProps; before: JsonProps }[] = [];
  const newBoxes: Box[] = [];
  for (const id of targets) {
    const r = rows.get(id)!;
    const S = spaces.get(String(r.parent ?? ROOT)) ?? IDENTITY;
    const Si = invert(S);
    const kind = kindFromName(String(r.type))!;
    const x = n(r.x);
    const y = n(r.y);
    const w = n(r.width);
    const h = n(r.height);
    const ro = n(r.rotation);
    const after: JsonProps = {};
    if (isLineKind(kind)) {
      const e = lineEndpoints(x, y, w, ro);
      let [p1x, p1y] = mapPt(...apply(S, e.x1, e.y1));
      let [p2x, p2y] = mapPt(...apply(S, e.x2, e.y2));
      if (dr) {
        const cx = (p1x + p2x) / 2;
        const cy = (p1y + p2y) / 2;
        const c = Math.cos(dr);
        const sn = Math.sin(dr);
        [p1x, p1y] = [cx + (p1x - cx) * c - (p1y - cy) * sn, cy + (p1x - cx) * sn + (p1y - cy) * c];
        [p2x, p2y] = [cx + (p2x - cx) * c - (p2y - cy) * sn, cy + (p2x - cx) * sn + (p2y - cy) * c];
      }
      const [l1x, l1y] = apply(Si, p1x, p1y);
      const [l2x, l2y] = apply(Si, p2x, p2y);
      Object.assign(after, lineFromEndpoints(l1x, l1y, l2x, l2y));
      delete after.height;
    } else {
      const [cx, cy] = apply(S, x + w / 2, y + h / 2);
      const [ncx, ncy] = mapPt(cx, cy);
      const nw = w * Math.abs(sx);
      const nh = h * Math.abs(sy);
      const [lcx, lcy] = apply(Si, ncx, ncy);
      after.x = lcx - nw / 2;
      after.y = lcy - nh / 2;
      if (sc) {
        after.width = nw;
        after.height = nh;
        if (kind === NodeKind.PATH && Array.isArray(r.points)) after.points = (r.points as number[]).map((v, i) => v * (i % 2 ? Math.abs(sy) : Math.abs(sx)));
        if (kind === NodeKind.TEXT && n(r.textSizing) !== TextSizing.FIXED) after.textSizing = TextSizing.FIXED;
      }
      if (dr) after.rotation = normRad(ro + dr);
    }
    for (const k of Object.keys(after)) {
      const v = after[k];
      if (typeof v === 'number') after[k] = Math.fround(v);
    }
    entries.push({ id, after, before: before(r, after) });
    const nb = boundsOf(r);
    if (nb) {
      const [bx, by] = mapPt(nb.x, nb.y);
      newBoxes.push({ x: Math.min(bx, bx + nb.w * sx), y: Math.min(by, by + nb.h * sy), w: Math.abs(nb.w * sx), h: Math.abs(nb.h * sy) });
    }
  }
  const ops = entries.map((e) => setOp(e.id, e.after));
  const nb = union(newBoxes);
  s.point(p, ids, nb);
  const res = await s.send(p, ops, (i) => entries[i]?.id);
  pushSetTxn(p, 'Transform', entries, res);
  return { text: editText(`transformed ${res.applied} · bounds ${fmtBounds(nb)}`, res), structured: editResult(p, res, { bounds: nb ? [nb.x, nb.y, nb.w, nb.h] : null }) };
}

// ---------------------------------------------------------------- arrange_nodes

/** New keys for moved items in `order` (sibling order after the move), between their nearest unmoved neighbours. */
function keysFor(order: { id: string; key: string }[], moved: Set<string>): Map<string, string> {
  const out = new Map<string, string>();
  let i = 0;
  while (i < order.length) {
    if (!moved.has(order[i].id)) {
      i++;
      continue;
    }
    let j = i;
    while (j < order.length && moved.has(order[j].id)) j++;
    const below = i > 0 ? order[i - 1].key : null;
    let above = j < order.length ? order[j].key : null;
    if (below !== null && above !== null && above <= below) above = null; // equal keys: fall back to "after below"
    const keys = nKeysBetween(below, above, j - i);
    for (let k = i; k < j; k++) out.set(order[k].id, keys[k - i]);
    i = j;
  }
  return out;
}

export async function arrangeNodes(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  s.requireEditor(p);
  const ids = s.nodeIds(a.ids);
  const order = str(a.order);
  const target = str(a.parentId) ? s.nodeId(a.parentId, 'parentId') : undefined;
  const afterId = str(a.afterId) ? s.nodeId(a.afterId, 'afterId') : undefined;
  if (!order && !target) throw badArgs(['give order (front/back/forward/backward) and/or parentId']);
  if (afterId && !target) throw badArgs(['afterId needs parentId (the parent that contains afterId)']);
  if (ids.includes(ROOT)) throw new ToolError('bad_args', 'the page root cannot be arranged', 'arrange its children');
  const rows = await s.readExisting(p, ids, ['id', 'type', 'parent', 'key', 'x', 'y', 'width', 'height', 'rotation', 'bounds']);
  const entries: { id: string; after: JsonProps; before: JsonProps }[] = [];

  if (target) {
    if (ids.includes(target)) throw badArgs([`parentId ${target} is one of the moved nodes`]);
    const sp = await s.spaces(p, new Set([target, ...ids.map((id) => String(rows.get(id)!.parent ?? ROOT))]));
    const T = sp.get(target)!;
    const Ti = invert(T);
    let keys: string[];
    if (afterId) keys = await placementKeys(s, p, target, afterId, ids.length);
    else if (order === 'back') {
      const kids = await s.childKeys(p, target);
      keys = nKeysBetween(null, kids.length ? kids[0].key : null, ids.length);
    } else keys = await s.keysOnTop(p, target, ids.length);
    // Keep the current paint order of the moved nodes (by page bounds order of the request).
    ids.forEach((id, i) => {
      const r = rows.get(id)!;
      const S = sp.get(String(r.parent ?? ROOT)) ?? IDENTITY;
      const w = n(r.width);
      const h = n(r.height);
      const world = mul(S, localMatrix(n(r.x), n(r.y), w, h, n(r.rotation)));
      const [cx, cy] = apply(world, w / 2, h / 2);
      const [lx, ly] = apply(Ti, cx, cy);
      const after: JsonProps = { parent: { parent: target, key: keys[i] }, x: Math.fround(lx - w / 2), y: Math.fround(ly - h / 2) };
      const newRot = normRad(rotationOf(world) - rotationOf(T));
      if (Math.abs(newRot - n(r.rotation)) > 1e-6) after.rotation = newRot;
      entries.push({ id, after, before: before(r, after) });
    });
  } else {
    const byParent = new Map<string, string[]>();
    for (const id of ids) {
      const parent = String(rows.get(id)!.parent ?? ROOT);
      const list = byParent.get(parent) ?? [];
      list.push(id);
      byParent.set(parent, list);
    }
    for (const [parent, list] of byParent) {
      const kids = await s.childKeys(p, parent);
      const sel = new Set(list);
      let next = kids.slice();
      if (order === 'front') next = [...kids.filter((k) => !sel.has(k.id)), ...kids.filter((k) => sel.has(k.id))];
      else if (order === 'back') next = [...kids.filter((k) => sel.has(k.id)), ...kids.filter((k) => !sel.has(k.id))];
      else if (order === 'forward') {
        for (let i = next.length - 2; i >= 0; i--) if (sel.has(next[i].id) && !sel.has(next[i + 1].id)) [next[i], next[i + 1]] = [next[i + 1], next[i]];
      } else if (order === 'backward') {
        for (let i = 1; i < next.length; i++) if (sel.has(next[i].id) && !sel.has(next[i - 1].id)) [next[i], next[i - 1]] = [next[i - 1], next[i]];
      } else throw badArgs([`order: "${order}" is not one of front, back, forward, backward`]);
      const keys = keysFor(next, sel);
      for (const id of list) {
        const k = keys.get(id);
        if (!k) continue;
        const r = rows.get(id)!;
        const after: JsonProps = { parent: { parent, key: k } };
        entries.push({ id, after, before: before(r, after) });
        if (parent === ROOT || p.topKey.has(parent)) p.foldKey(parent, k);
      }
    }
  }
  if (!entries.length) return { text: `seq ${p.seq} · nothing to change (already in place)`, structured: { pageId: p.pageId, seq: p.seq, applied: 0, rejected: [] } };
  const ops = entries.map((e) => setOp(e.id, e.after));
  s.point(p, ids, union(ids.map((id) => boundsOf(rows.get(id))).filter((b): b is Box => b !== null)));
  const res = await s.send(p, ops, (i) => entries[i]?.id);
  pushSetTxn(p, target ? 'Move into' : `Arrange ${order}`, entries, res);
  return { text: editText(`arranged ${res.applied}`, res), structured: editResult(p, res) };
}

// ---------------------------------------------------------------- duplicate_nodes

export async function duplicateNodes(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  s.requireEditor(p);
  const ids = s.nodeIds(a.ids);
  if (ids.includes(ROOT)) throw new ToolError('bad_args', 'the page root cannot be duplicated', 'duplicate its children');
  const dx = num(a.dx) ?? 10;
  const dy = num(a.dy) ?? 10;
  const target = str(a.parentId) ? s.nodeId(a.parentId, 'parentId') : undefined;
  const { trees, missing } = await readSubtrees(s, p, ids);
  if (!trees.length) throw new ToolError('not_found', `no such node(s): ${missing.slice(0, 10).join(', ')}`, 'find_nodes or get_outline for current ids');
  const total = trees.reduce((acc, t) => acc + t.rows.length, 0);
  if (total > MAX_CREATE) throw new ToolError('too_large', `${total} nodes to copy (max ${MAX_CREATE} per call)`, 'duplicate fewer or smaller nodes per call');
  const parents = new Set(trees.map((t) => target ?? String(t.root.parent ?? ROOT)));
  const sp = await s.spaces(p, new Set([...parents, ...trees.map((t) => String(t.root.parent ?? ROOT))]));
  // Keys: same parent -> right above each original; another parent -> on top of it.
  const keyOf = new Map<string, string>();
  const byTarget = new Map<string, Subtree[]>();
  for (const t of trees) {
    const tp = target ?? String(t.root.parent ?? ROOT);
    const list = byTarget.get(tp) ?? [];
    list.push(t);
    byTarget.set(tp, list);
  }
  for (const [tp, list] of byTarget) {
    if (target) {
      const keys = await s.keysOnTop(p, tp, list.length);
      list.forEach((t, i) => keyOf.set(String(t.root.id), keys[i]));
    } else {
      const kids = await s.childKeys(p, tp);
      const pos = new Map(kids.map((k, i) => [k.id, i]));
      for (const t of list) {
        const id = String(t.root.id);
        const i = pos.get(id) ?? -1;
        const below = kids[i]?.key ?? String(t.root.key);
        let above: string | null = null;
        for (let j = i + 1; j < kids.length; j++) if (kids[j].key > below) {
          above = kids[j].key;
          break;
        }
        keyOf.set(id, keyBetween(below, above));
        if (above === null) p.trackParent(tp, keyOf.get(id)!);
      }
    }
  }
  const ops: Op[] = [];
  const newRoots: string[] = [];
  const newBoxes: Box[] = [];
  for (const [tp, list] of byTarget) {
    const T = sp.get(tp) ?? IDENTITY;
    const Ti = invert(T);
    const nodes: BlockNode[] = [];
    for (const t of list) {
      const remap = new Map<string, NodeId>();
      for (const r of t.rows) remap.set(String(r.id), p.conn.newId());
      const r = t.root;
      const S = sp.get(String(r.parent ?? ROOT)) ?? IDENTITY;
      const w = n(r.width);
      const h = n(r.height);
      const world = mul(S, localMatrix(n(r.x), n(r.y), w, h, n(r.rotation)));
      const [cx, cy] = apply(world, w / 2, h / 2);
      const [lx, ly] = apply(Ti, cx + dx, cy + dy);
      const rootProps: JsonProps = { x: lx - w / 2, y: ly - h / 2 };
      const newRot = normRad(rotationOf(world) - rotationOf(T));
      if (Math.abs(newRot - n(r.rotation)) > 1e-6) rootProps.rotation = newRot;
      nodes.push(...blockNodesOf(t, remap, nid(tp), keyOf.get(String(r.id)), rootProps));
      newRoots.push(formatNodeId(remap.get(String(r.id))!));
      const b = boundsOf(r);
      if (b) newBoxes.push({ x: b.x + dx, y: b.y + dy, w: b.w, h: b.h });
    }
    ops.push(createBulk(nid(tp), nodes));
  }
  const nb = union(newBoxes);
  s.point(p, newRoots, nb);
  const res = await s.send(p, ops, () => 'copies (bulk)');
  const rejectedIdx = new Set(res.rejected.map((r) => r.index));
  const accepted = ops.filter((_, i) => !rejectedIdx.has(i));
  if (accepted.length) {
    p.pushUndo({
      label: `Duplicate ${trees.length}`,
      undo: [{ k: OpKind.DELETE, ids: newRoots.map(nid).sort((x, y) => x - y) }],
      redo: accepted.map((op) => ({ k: OpKind.RESTORE, block: (op as { block: Uint8Array }).block })),
      ids: newRoots,
    });
  }
  const lines = newRoots.slice(0, 50).map((id, i) => `${id} ${fmtBounds(newBoxes[i])}`);
  return {
    text: editText(`duplicated ${accepted.length ? trees.length : 0}${total > trees.length ? ` (${total} nodes)` : ''}`, res, accepted.length ? `\nnew id bounds\n${lines.join('\n')}` : ''),
    structured: editResult(p, res, { ids: newRoots }),
  };
}

// ---------------------------------------------------------------- set_selection

export async function setSelection(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  const ids = Array.isArray(a.ids) && a.ids.length ? s.nodeIds(a.ids) : [];
  if (!ids.length) {
    p.room.setPresence({ selection: { mode: 'ids', ids: [] } });
    return { text: 'selection cleared', structured: { pageId: p.pageId, seq: p.seq, ids: [] } };
  }
  const rows = await s.readExisting(p, ids, ['id', 'type', 'bounds']);
  const box = union([...rows.values()].map((r) => boundsOf(r)).filter((b): b is Box => b !== null));
  s.point(p, ids, box);
  return { text: `selected ${ids.length}${box ? ` · bounds ${fmtBounds(box)}` : ''}`, structured: { pageId: p.pageId, seq: p.seq, ids, bounds: box ? [box.x, box.y, box.w, box.h] : null } };
}

// ---------------------------------------------------------------- undo / redo

function sameValue(name: string, cur: unknown, expected: unknown, row: Row): boolean {
  if (name === 'parent') {
    const w = expected as { parent: string; key: string };
    return row.parent === w.parent && row.key === w.key;
  }
  // Opacity is stored at 1/255 precision (props.ts).
  if (name === 'opacity') return typeof cur === 'number' && Math.round(cur * 255) === Math.round(Number(expected) * 255);
  if (name === 'fill' || name === 'stroke') return (cur === null || cur === undefined ? 0 : hexToColor(String(cur))) === hexToColor(String(expected));
  if (typeof expected === 'number') return typeof cur === 'number' && Math.abs(cur - expected) <= 1e-3 + 1e-5 * Math.abs(expected);
  if (Array.isArray(expected)) return Array.isArray(cur) && cur.length === expected.length && cur.every((v, i) => Math.abs(Number(v) - Number(expected[i])) <= 1e-3);
  return cur === expected;
}

/**
 * Replays one step. Property steps write `before` (undo) or `after` (redo) only for props whose current
 * value is still what this agent left there, so undo never overwrites someone else's later edit.
 * Returns the step to push on the opposite stack (restricted to what was replayed).
 */
async function replay(s: AgentSession, p: OpenPage, t: Txn, dir: 'undo' | 'redo'): Promise<{ res: SendResult | null; skipped: number; txn: Txn }> {
  if (!t.sets) return { res: await s.send(p, (dir === 'undo' ? t.undo : t.redo) ?? []), skipped: 0, txn: t };
  const fields = new Set<string>(['id', 'type', 'parent', 'key']);
  for (const e of t.sets) for (const k of Object.keys(e.after)) fields.add(k);
  const { rows } = await s.readNodes(p, t.sets.map((e) => e.id), [...fields]);
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const next: { id: string; before: JsonProps; after: JsonProps }[] = [];
  const ops: Op[] = [];
  let skipped = 0;
  for (const e of t.sets) {
    const row = byId.get(e.id);
    const expect = dir === 'undo' ? e.after : e.before;
    const write = dir === 'undo' ? e.before : e.after;
    if (!row || row.type === null || row.type === undefined) {
      skipped += Object.keys(expect).length;
      continue;
    }
    const before: JsonProps = {};
    const after: JsonProps = {};
    for (const k of Object.keys(expect)) {
      if (!sameValue(k, row[k], expect[k], row)) {
        skipped++;
        continue;
      }
      before[k] = e.before[k];
      after[k] = e.after[k];
    }
    if (!Object.keys(after).length) continue;
    const subset: JsonProps = {};
    for (const k of Object.keys(after)) subset[k] = write[k];
    ops.push(setOp(e.id, subset));
    next.push({ id: e.id, before, after });
  }
  const txn: Txn = { label: t.label, ids: next.map((e) => e.id), sets: next };
  if (!ops.length) return { res: null, skipped, txn };
  return { res: await s.send(p, ops), skipped, txn };
}

async function undoRedo(s: AgentSession, a: Args, dir: 'undo' | 'redo'): Promise<ToolOutput> {
  const p = s.requirePage();
  s.requireEditor(p);
  const steps = num(a.steps) ?? 1;
  const from = dir === 'undo' ? p.undo : p.redo;
  if (!from.length) return { text: `nothing to ${dir} (only your own edits on this page, this session)`, structured: { pageId: p.pageId, seq: p.seq, applied: 0, rejected: [] } };
  const lines: string[] = [];
  let applied = 0;
  const rejected: SendResult['rejected'] = [];
  let seq = p.seq;
  for (let i = 0; i < steps && from.length; i++) {
    const t = from.pop()!;
    const { res, skipped, txn } = await replay(s, p, t, dir);
    if (res) {
      applied += res.applied;
      rejected.push(...res.rejected);
      seq = Math.max(seq, res.seq);
    }
    if (txn.sets ? txn.sets.length : true) p.keep(dir === 'undo' ? 'redo' : 'undo', txn);
    const note = skipped ? ` (kept ${skipped} value${skipped === 1 ? '' : 's'} someone else changed since)` : '';
    const rej = res?.rejected.length ? ` (${res.rejected.length} skipped: nodes changed or deleted by others)` : '';
    lines.push(`${dir === 'undo' ? 'undid' : 'redid'} "${t.label}"${note}${rej}`);
    s.point(p, txn.ids.slice(0, 1000), null);
  }
  return {
    text: `seq ${seq} · ${lines.join('; ')}${from.length ? ` · ${from.length} more ${dir} step(s)` : ''}`,
    structured: { pageId: p.pageId, seq, applied, rejected },
  };
}

export const undo = (s: AgentSession, a: Args) => undoRedo(s, a, 'undo');
export const redo = (s: AgentSession, a: Args) => undoRedo(s, a, 'redo');

