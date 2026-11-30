// Tool errors that tell the agent how to fix the call. Every failure an agent can act on is a ToolError:
// `message` says what went wrong, `hint` says what to do next (which tool, which argument). The server
// returns them as `isError: true` results with one line each, never as protocol errors, so the agent
// sees them and can retry.

export class ToolError extends Error {
  readonly hint: string;
  /** Stable code for tests and structured clients (bad_args, no_page, not_found, read_only, ...). */
  readonly code: string;
  constructor(code: string, message: string, hint = '') {
    super(message);
    this.code = code;
    this.hint = hint;
  }

  toText(): string {
    return this.hint ? `${this.code}: ${this.message}. Fix: ${this.hint}` : `${this.code}: ${this.message}`;
  }
}

export const noPage = () => new ToolError('no_page', 'no page is open', 'call open_page {fileId} first (list_projects -> list_files give ids)');

export function badArgs(problems: string[], hint = 'correct the listed arguments and call again'): ToolError {
  const shown = problems.slice(0, 12);
  const more = problems.length > shown.length ? `; +${problems.length - shown.length} more` : '';
  return new ToolError('bad_args', shown.join('; ') + more, hint);
}

/** Levenshtein distance, small strings only (property-name suggestions). */
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 3) return 99;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

/** Common names agents reach for (CSS, SVG, other design tools) -> our property names. */
const SYNONYMS: Record<string, string> = {
  color: 'fill', colour: 'fill', background: 'fill', backgroundcolor: 'fill', bg: 'fill', fillcolor: 'fill',
  bordercolor: 'stroke', strokecolor: 'stroke', outline: 'stroke', borderwidth: 'strokeWidth', linewidth: 'strokeWidth',
  radius: 'cornerRadius', borderradius: 'cornerRadius', rx: 'cornerRadius', alpha: 'opacity',
  w: 'width', h: 'height', left: 'x', top: 'y', angle: 'rotation', rotate: 'rotation',
  content: 'text', label: 'text', value: 'text', characters: 'text', size: 'fontSize', fontsize: 'fontSize', weight: 'fontWeight',
  align: 'textAlign', textalignhorizontal: 'textAlign', hidden: 'visible', clip: 'clipContent', clipscontent: 'clipContent',
  kind: 'type', nodetype: 'type', title: 'name',
};

/** "did you mean fill?" for an unknown name, or ''. */
export function suggest(name: string, candidates: readonly string[]): string {
  const lower = name.toLowerCase();
  const syn = SYNONYMS[lower.replace(/[-_ ]/g, '')];
  if (syn && candidates.includes(syn)) return ` (did you mean ${syn}?)`;
  let best = '';
  let bestD = 3;
  for (const c of candidates) {
    const d = c.toLowerCase() === lower ? 0 : editDistance(lower, c.toLowerCase());
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best ? ` (did you mean ${best}?)` : '';
}
