// Stable short handles for projects, files and pages: the shortest unique prefix (min 8 hex chars) of the
// UUID, like git's short SHAs. Deterministic, so the same object has the same handle in every session and in
// every output; tools accept the handle or the full UUID. Node ids ("3:1042") are already short and stable.
// Known ids are kept sorted (a handle needs only its two neighbours) and capped per kind (oldest forgotten),
// so listing a project with thousands of files costs O(n log n), not O(n^2), and memory stays bounded.

import { ToolError } from './errors.ts';

export type HandleKind = 'project' | 'file' | 'page';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIX_RE = /^[0-9a-f]{4,}(-[0-9a-f-]*)?$/i;
const MIN = 8;
/** Ids remembered per kind and session. */
export const HANDLES_MAX = 20_000;

class Known {
  /** id -> label, in insertion order (eviction). */
  readonly labels = new Map<string, string>();
  /** The same ids, sorted. */
  readonly sorted: string[] = [];

  /** Index of the first id >= s. */
  lowerBound(s: string): number {
    let lo = 0;
    let hi = this.sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.sorted[mid] < s) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  add(id: string, label: string): void {
    if (this.labels.has(id)) {
      this.labels.set(id, label);
      return;
    }
    this.labels.set(id, label);
    this.sorted.splice(this.lowerBound(id), 0, id);
    if (this.labels.size > HANDLES_MAX) {
      const oldest = this.labels.keys().next().value!;
      this.labels.delete(oldest);
      this.sorted.splice(this.lowerBound(oldest), 1);
    }
  }
}

function commonPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

export class Handles {
  private readonly known: Record<HandleKind, Known> = { project: new Known(), file: new Known(), page: new Known() };

  /** Records full ids (and their labels for error messages). */
  remember(kind: HandleKind, id: string, label = ''): void {
    this.known[kind].add(id.toLowerCase(), label);
  }

  /** Short handle for a full id (shortest unique prefix among known ids of that kind, >= 8 chars). */
  short(kind: HandleKind, id: string): string {
    const full = id.toLowerCase();
    const k = this.known[kind];
    if (!k.labels.has(full)) this.remember(kind, full);
    const i = k.lowerBound(full);
    let n = MIN;
    // Sorted order: the longest common prefix with any other id is with a direct neighbour.
    for (const j of [i - 1, i + 1]) {
      const other = k.sorted[j];
      if (other !== undefined && other !== full) n = Math.max(n, commonPrefix(full, other) + 1);
    }
    return full.slice(0, Math.min(n, full.length));
  }

  /** Full id for a handle or UUID; null when the prefix matches nothing known. Throws when ambiguous. */
  lookup(kind: HandleKind, input: string): string | null {
    const s = input.trim().toLowerCase();
    if (UUID_RE.test(s)) return s;
    if (s.length > 36 || !PREFIX_RE.test(s)) throw new ToolError('bad_args', `${JSON.stringify(input.slice(0, 64))} is not a ${kind} id`, `pass the short id shown by list_${kind === 'page' ? 'pages' : kind + 's'} (e.g. "1a2b3c4d") or the full UUID`);
    const k = this.known[kind];
    const hits: string[] = [];
    for (let i = k.lowerBound(s); i < k.sorted.length && k.sorted[i].startsWith(s) && hits.length < 5; i++) hits.push(k.sorted[i]);
    if (hits.length > 1) throw new ToolError('bad_args', `${kind} id "${s}" is ambiguous (${hits.length > 4 ? '5+' : hits.length} matches)`, `use more characters: ${hits.slice(0, 4).map((h) => h.slice(0, 12)).join(', ')}`);
    return hits[0] ?? null;
  }

  isUuid(s: string): boolean {
    return UUID_RE.test(s.trim());
  }
}
