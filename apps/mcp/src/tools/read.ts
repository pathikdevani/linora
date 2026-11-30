// Reading: get_outline, find_nodes, get_nodes, get_changes, get_peers, render. All reads go to the doc-worker
// query routes through the API, with minSeq = the agent's latest seq (read-your-writes).

import { CREATABLE_TYPES, DEFAULT_FIELDS, NODE_FIELDS, PRESENCE_TOOLS, formatNodeId, type ApiResponse } from '@linorahq/shared';
import { ToolError, badArgs, suggest } from '../errors.ts';
import { estimateTokens, fmtBounds, fmtIds, fmtNum, fmtTable } from '../format.ts';
import type { AgentSession } from '../session.ts';
import { num, str, type Args, type ToolOutput } from './common.ts';

/** Outline budget for the default call: stays under 2,000 tokens even on the 682K-node page. */
export const OUTLINE_TOKEN_BUDGET = 1800;
/** render {ids}: at most this many ids (they go in the URL); a region covers more. */
export const RENDER_MAX_IDS = 500;

function fieldsArg(v: unknown, allowAll: boolean): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw badArgs(['fields: expected an array of field names']);
  const valid = allowAll ? [...NODE_FIELDS, 'all'] : [...NODE_FIELDS];
  const problems: string[] = [];
  for (const f of v) if (typeof f !== 'string' || !valid.includes(f as never)) problems.push(`fields: unknown "${String(f)}"${suggest(String(f), valid)}`);
  if (problems.length) throw badArgs(problems, `valid fields: ${valid.join(', ')}`);
  return v.includes('id') || v.includes('all') ? (v as string[]) : ['id', ...(v as string[])];
}

export async function getOutline(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  const root = str(a.rootId) ? s.nodeId(a.rootId, 'rootId') : undefined;
  const depth = num(a.depth) ?? 2;
  const explicit = num(a.maxNodes);
  // Default calls size the first request from the tokens/line seen on this page, so one request usually fits.
  let maxNodes = explicit ?? (p.outlineTokensPerLine ? Math.max(10, Math.min(100, Math.floor(OUTLINE_TOKEN_BUDGET / p.outlineTokensPerLine) - 2)) : 100);
  const cursor = str(a.cursor);
  const query = (m: number) => s.api.call('outline', { fileId: p.fileId, pageId: p.pageId }, { query: { ...(root ? { root } : {}), depth, maxNodes: m, ...(cursor ? { cursor } : {}), minSeq: s.minSeq(p) } });
  let res = await query(maxNodes);
  // Budget guard for default calls: names longer than usual can push 100 lines past the budget.
  if (explicit === undefined) {
    const t = estimateTokens(res.outline);
    const lines = res.outline.split('\n').length;
    if (lines > 5) p.outlineTokensPerLine = t / lines;
    if (t > OUTLINE_TOKEN_BUDGET && maxNodes > 10) {
      maxNodes = Math.max(10, Math.floor((maxNodes * OUTLINE_TOKEN_BUDGET) / t) - 2);
      res = await query(maxNodes);
    }
  }
  if (res.seq > p.seq) p.seq = res.seq;
  const more = res.truncated && res.nextCursor ? `\nmore: cursor="${res.nextCursor}"` : '';
  return {
    text: `seq ${res.seq}\n${res.outline}${more}`,
    structured: { pageId: p.pageId, seq: res.seq, outline: res.outline, truncated: res.truncated, nextCursor: res.nextCursor },
  };
}

export async function findNodes(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  const fields = fieldsArg(a.fields, false);
  const body: Record<string, unknown> = { minSeq: s.minSeq(p) };
  for (const k of ['name', 'nameRegex', 'text'] as const) if (str(a[k])) body[k] = a[k];
  if (Array.isArray(a.types)) {
    const bad = a.types.filter((t) => !(CREATABLE_TYPES as readonly string[]).includes(String(t)));
    if (bad.length) throw badArgs([`types: unknown ${bad.join(', ')}${suggest(String(bad[0]), CREATABLE_TYPES)}`], `types: ${CREATABLE_TYPES.join(', ')}`);
    body.types = a.types;
  }
  if (a.region && typeof a.region === 'object') body.region = a.region;
  if (str(a.within)) body.within = s.nodeId(a.within, 'within');
  if (num(a.maxDepth) !== undefined) body.maxDepth = a.maxDepth;
  if (fields) body.fields = fields;
  body.limit = num(a.limit) ?? 100;
  if (str(a.cursor)) body.cursor = a.cursor;
  if (!body.name && !body.nameRegex && !body.text && !body.types && !body.region && !body.within) {
    throw new ToolError('bad_args', 'give at least one filter (name, nameRegex, types, text, region or within)', 'for structure use get_outline; e.g. {"types":["text"],"text":"Sign up"}');
  }
  const res = (await s.api.call('searchNodes', { fileId: p.fileId, pageId: p.pageId }, { body: body as never })) as ApiResponse<'searchNodes'>;
  if (res.seq > p.seq) p.seq = res.seq;
  return { text: fmtTable(res, `seq ${res.seq}`), structured: { ...res, pageId: p.pageId } };
}

export async function getNodes(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  const ids = s.nodeIds(a.ids);
  if (!ids.length) throw badArgs(['ids: needs at least 1 id']);
  const fields = fieldsArg(a.fields, true) ?? [...DEFAULT_FIELDS];
  const childDepth = num(a.childDepth) ?? 0;
  const res = (await s.api.call('getNodes', { fileId: p.fileId, pageId: p.pageId }, { body: { ids, fields: fields as never, childDepth, minSeq: s.minSeq(p) } })) as ApiResponse<'getNodes'>;
  if (res.seq > p.seq) p.seq = res.seq;
  const missing = res.rows.filter((r) => r[res.columns.indexOf('type')] === null).map((r) => r[0]);
  let text = fmtTable({ ...res, nextCursor: null }, `seq ${res.seq}`);
  if (res.truncated) text += `\ntruncated at ${res.rows.length}/${res.total} rows: ask for fewer ids or a smaller childDepth`;
  if (missing.length && res.columns.includes('type')) text += `\nmissing (deleted?): ${missing.join(' ')}`;
  return { text, structured: { ...res, pageId: p.pageId } };
}

export async function getChanges(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  const since = num(a.sinceSeq);
  if (since === undefined || since < 0) throw badArgs(['sinceSeq: required (a seq from an earlier result)']);
  const limit = num(a.limit) ?? 500;
  let created: string[];
  let changed: string[];
  let deleted: string[];
  // Catch up first: the page head (doc worker) tells which seq the live log must have reached.
  try {
    const head = await s.api.call('changes', { fileId: p.fileId, pageId: p.pageId }, { query: { since: Math.max(p.room.seq, since), limit: 1 } });
    const end = Date.now() + 1500;
    while (p.room.seq < head.seq && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    if (head.seq > p.seq) p.seq = head.seq;
  } catch {
    // head unknown (query tier down): answer from what the live log has
  }
  let seq = Math.max(p.seq, p.room.seq);
  let source = 'live';
  const local = p.changesSince(since);
  if (local) ({ created, changed, deleted } = local);
  else {
    const res = await s.api.call('changes', { fileId: p.fileId, pageId: p.pageId }, { query: { since, limit } });
    seq = Math.max(seq, res.seq);
    // The journal mixes authors; drop the agent's own creations (its id space) at least.
    const mine = `${p.clientId}:`;
    created = res.created.filter((id) => !id.startsWith(mine));
    changed = res.changed;
    deleted = res.deleted;
    source = 'journal (includes your own edits)';
  }
  const truncated = created.length > limit || changed.length > limit || deleted.length > limit;
  created = created.slice(0, limit);
  changed = changed.slice(0, limit);
  deleted = deleted.slice(0, limit);
  const none = !created.length && !changed.length && !deleted.length;
  const text = none
    ? `seq ${seq} · no changes by others since ${since}`
    : `seq ${seq} · since ${since} · ${source}\ncreated ${fmtIds(created)}\nchanged ${fmtIds(changed)}\ndeleted ${fmtIds(deleted)}${truncated ? `\ntruncated at ${limit} per list` : ''}`;
  return { text, structured: { pageId: p.pageId, seq, created, changed, deleted, truncated } };
}

export async function getPeers(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  const maxSel = num(a.maxSelection) ?? 50;
  const peers = p.peers();
  const lines: string[] = [];
  const out = peers.map((peer) => {
    const sel = peer.selection.mode === 'ids' ? peer.selection.ids.map(formatNodeId) : [];
    const count = peer.selection.mode === 'ids' ? sel.length : peer.selection.count;
    const parts = [`${JSON.stringify(peer.name)} ${peer.kind}`];
    if (peer.cursor) parts.push(`cursor ${fmtNum(peer.cursor.x)},${fmtNum(peer.cursor.y)}`);
    if (peer.viewport) parts.push(`viewport ${fmtBounds(peer.viewport)}`);
    if (peer.tool) parts.push(`tool ${PRESENCE_TOOLS[peer.tool] ?? peer.tool}`);
    if (count) parts.push(`selected ${count}: ${peer.selection.mode === 'ids' ? fmtIds(sel.slice(0, maxSel)) : `bounds ${fmtBounds(peer.selection.bounds)}`}`);
    lines.push(parts.join(' · '));
    return { name: peer.name, kind: peer.kind, color: peer.color, cursor: peer.cursor, viewport: peer.viewport, selection: sel.slice(0, maxSel), selectionCount: count };
  });
  const others = p.room.others ? `\n+${p.room.others} more not shown` : '';
  return { text: `${peers.length} peers${lines.length ? '\n' + lines.join('\n') : ''}${others}`, structured: { pageId: p.pageId, seq: p.seq, peers: out } };
}

/** PNG width/height from the IHDR chunk. */
function pngSize(b: Uint8Array): [number, number] | null {
  if (b.length < 24 || b[0] !== 0x89 || b[1] !== 0x50) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return [v.getUint32(16), v.getUint32(20)];
}

export async function render(s: AgentSession, a: Args): Promise<ToolOutput> {
  const p = s.requirePage();
  const format = a.format === 'svg' ? 'svg' : 'png';
  const query: Record<string, unknown> = { maxSize: num(a.maxSize) ?? 768, format, minSeq: s.minSeq(p) };
  // The ids travel in the render URL (the API caps request headers at 16 KiB): 500 ids stay under 10 KB.
  if (Array.isArray(a.ids) && a.ids.length) query.ids = s.nodeIds(a.ids, 'ids', RENDER_MAX_IDS).join(',');
  else if (a.region && typeof a.region === 'object') {
    const r = a.region as Record<string, number>;
    Object.assign(query, { x: r.x, y: r.y, w: r.w, h: r.h });
  }
  const res = await s.api.binary('render', { fileId: p.fileId, pageId: p.pageId }, query as never);
  if (res.seq !== null && res.seq > p.seq) p.seq = res.seq;
  if (format === 'svg') {
    const svg = new TextDecoder().decode(res.bytes);
    return { text: `seq ${res.seq ?? p.seq} · svg ${svg.length} chars\n${svg}`, structured: { pageId: p.pageId, seq: res.seq ?? p.seq, format: 'svg', svg } };
  }
  const size = pngSize(res.bytes);
  return {
    text: `seq ${res.seq ?? p.seq} · png${size ? ` ${size[0]}x${size[1]}` : ''} ${Math.round(res.bytes.length / 1024)} KiB`,
    image: { data: Buffer.from(res.bytes).toString('base64'), mimeType: 'image/png' },
    structured: { pageId: p.pageId, seq: res.seq ?? p.seq, format: 'png', width: size?.[0], height: size?.[1], bytes: res.bytes.length },
  };
}
