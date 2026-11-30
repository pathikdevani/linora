// Node id lists from agents: ids ("3:1042"), refs from create_nodes and runs ("5:1-40"). This is the only
// place that turns an agent's list into ids, and it enforces the per-call id budget while it expands
// (SR-02): a run is checked for syntax and bounds first, then refused when it is wider than what is left
// of the budget, so a call never allocates more than MAX_IDS_PER_CALL ids however many runs it sends.
// The budget counts every id a run walks, duplicates included (S2-S1): repeating one run 10,000 times is
// refused after MAX_IDS_PER_CALL ids of work instead of walking it every time (~3 s of CPU per call).

import { CLIENT_LIMIT, COUNTER_LIMIT } from '@linorahq/shared';
import { ToolError } from './errors.ts';

/** Ids one call may name (expanded runs included). Matches the `ids` maxItems in shared/src/mcp.ts. */
export const MAX_IDS_PER_CALL = 10_000;

const RUN_RE = /^(\d{1,8}):(\d{1,9})-(\d{1,9})$/;
const fmt = (n: number) => n.toLocaleString('en-US');

export interface IdRun {
  client: number;
  from: number;
  to: number;
}

/**
 * "c:a-b" -> {client, from, to} with no allocation; null when `s` is not run syntax. Throws a bad_args
 * ToolError for run syntax with bad bounds (a > b, client or counter out of the id space).
 */
export function parseIdRun(s: string, what = 'ids[]'): IdRun | null {
  const m = RUN_RE.exec(s.trim());
  if (!m) return null;
  const client = Number(m[1]);
  const from = Number(m[2]);
  const to = Number(m[3]);
  if (from > to) throw new ToolError('bad_args', `${what}: run "${s.trim()}" counts down`, `write runs low to high, e.g. "${client}:${to}-${from}"`);
  if (client >= CLIENT_LIMIT || to >= COUNTER_LIMIT) throw new ToolError('bad_args', `${what}: run "${s.trim()}" is outside the id space`, `clients are < ${CLIENT_LIMIT} and counters < ${COUNTER_LIMIT}; use ids from get_outline or find_nodes`);
  return { client, from, to };
}

/**
 * Expands an id list into unique canonical ids, in order. `single` resolves one id or ref (and throws for
 * anything else). The budget is checked before each run is expanded and before each new single id is
 * added, so at most `max` ids are ever allocated. Runs are charged their full width even when they repeat
 * ids already seen, so all runs together walk at most `max` ids.
 */
export function expandIdList(list: unknown, single: (v: unknown, what: string) => string, what = 'ids', max = MAX_IDS_PER_CALL): string[] {
  if (!Array.isArray(list)) throw new ToolError('bad_args', `${what} must be an array of node ids`, 'e.g. ["3:1042", "3:1043"] or runs like ["5:1-40"]');
  const out: string[] = [];
  const seen = new Set<string>();
  /** Ids walked by runs so far, duplicates included (S2-S1). */
  let walked = 0;
  const over = (detail: string) => new ToolError('bad_args', `${what}: at most ${fmt(max)} ids per call (${detail})`, `split into several calls of at most ${fmt(max)} ids`);
  for (let i = 0; i < list.length; i++) {
    const v = list[i];
    const run = typeof v === 'string' ? parseIdRun(v, `${what}[${i}]`) : null;
    if (run) {
      const width = run.to - run.from + 1;
      const left = max - Math.max(out.length, walked);
      if (width > left) throw over(`${what}[${i}] "${String(v).trim()}" is ${fmt(width)} ids and ${fmt(left)} are left`);
      walked += width;
      for (let n = run.from; n <= run.to; n++) {
        const id = `${run.client}:${n}`;
        if (!seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
      continue;
    }
    const id = single(v, `${what}[${i}]`);
    if (seen.has(id)) continue;
    if (out.length >= max) throw over(`more than ${fmt(max)} given`);
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Expands one run ("5:1-3" -> ["5:1", "5:2", "5:3"]) within `max`; null when `s` is not a valid run. */
export function expandIdRun(s: string, max = MAX_IDS_PER_CALL): string[] | null {
  let run: IdRun | null;
  try {
    run = parseIdRun(s);
  } catch {
    return null;
  }
  if (!run) return null;
  return expandIdList([s], () => '', 'run', max);
}
