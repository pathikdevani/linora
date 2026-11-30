// Compact text renderings for agents. Every byte here is paid for in the agent's context on every call, so:
// tables are a header line + space-separated rows (strings JSON-quoted, numbers rounded to 0.01, bounds as
// x,y,w,h, null as -), id lists compress runs ("5:1-1000"), and nothing repeats what the agent sent.
// Runs coming back from agents are expanded (within the per-call budget) by ids.ts.

import { toMcpValue } from './convert.ts';

/** Rounds to 2 decimals and drops trailing zeros. */
export function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  const r = Math.round(n * 100) / 100;
  return String(Object.is(r, -0) ? 0 : r);
}

export function fmtCell(field: string, raw: unknown): string {
  const v = toMcpValue(field, raw);
  if (v === null || v === undefined) return '-';
  if (typeof v === 'number') return fmtNum(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'string') {
    if (field === 'id' || field === 'type' || field === 'parent' || field === 'fill' || field === 'stroke' || field === 'textAlign' || field === 'textSizing' || field === 'key') return v;
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    if (field === 'points') {
      const pts = v as [number, number][];
      const shown = pts.slice(0, 16).map((p) => `${fmtNum(p[0])},${fmtNum(p[1])}`).join(' ');
      return pts.length > 16 ? `[${shown} +${pts.length - 16}]` : `[${shown}]`;
    }
    return (v as unknown[]).map((x) => (typeof x === 'number' ? fmtNum(x) : String(x))).join(',');
  }
  return JSON.stringify(v);
}

export interface TableLike {
  columns: string[];
  rows: unknown[][];
  total: number;
  truncated: boolean;
  nextCursor: string | null;
}

/** "id type name bounds\n3:5 rect \"Button\" 10,20,100,40" (+ a paging line when truncated). */
export function fmtTable(t: TableLike, head = ''): string {
  const lines: string[] = [];
  const shown = t.rows.length;
  const meta = `${head}${head ? ' ' : ''}${shown}${t.total !== shown ? `/${t.total}` : ''} rows`;
  lines.push(meta);
  if (shown) {
    lines.push(t.columns.join(' '));
    for (const r of t.rows) lines.push(r.map((v, i) => fmtCell(t.columns[i], v)).join(' '));
  }
  if (t.truncated && t.nextCursor) lines.push(`more: cursor="${t.nextCursor}"`);
  return lines.join('\n');
}

/** Compresses ids "c:n" into runs per client: ["5:1","5:2","5:3","7:9"] -> "5:1-3 7:9". */
export function fmtIds(ids: readonly string[], max = 400): string {
  if (!ids.length) return '-';
  const parts: string[] = [];
  let i = 0;
  while (i < ids.length && parts.length < max) {
    const [c, n] = ids[i].split(':');
    const start = Number(n);
    let end = start;
    let j = i + 1;
    while (j < ids.length) {
      const [c2, n2] = ids[j].split(':');
      if (c2 !== c || Number(n2) !== end + 1) break;
      end++;
      j++;
    }
    parts.push(end > start ? `${c}:${start}-${end}` : ids[i]);
    i = j;
  }
  return i < ids.length ? `${parts.join(' ')} +${ids.length - i} more` : parts.join(' ');
}

export function fmtBounds(b: readonly number[] | { x: number; y: number; w: number; h: number } | null | undefined): string {
  if (!b) return '-';
  if (Array.isArray(b)) return b.map(fmtNum).join(',');
  const r = b as { x: number; y: number; w: number; h: number };
  return `${fmtNum(r.x)},${fmtNum(r.y)},${fmtNum(r.w)},${fmtNum(r.h)}`;
}

/**
 * Conservative token estimate for compact text (no tokenizer dependency): each run of letters costs
 * ceil(len / 4), each run of digits ceil(len / 3), every other non-space character 1, and every newline or
 * indentation run 1. Measured against real outlines it over-counts slightly, so budgets stay safe.
 */
export function estimateTokens(s: string): number {
  let t = 0;
  const re = /[A-Za-z]+|[0-9]+|\n[ \t]*|[ \t]+|[^\sA-Za-z0-9]/g;
  for (const m of s.matchAll(re)) {
    const x = m[0];
    const c = x.charCodeAt(0);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) t += Math.ceil(x.length / 4);
    else if (c >= 48 && c <= 57) t += Math.ceil(x.length / 3);
    else if (x[0] === '\n') t += 1;
    else if (x[0] === ' ' || x[0] === '\t') t += x.length > 1 ? 1 : 0;
    else t += 1;
  }
  return t;
}
