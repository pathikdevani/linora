// Shared tool plumbing: the result shape every tool returns and small renderers used by several groups.

import type { AgentSession, SendResult } from '../session.ts';

export interface ToolOutput {
  /** Compact text the agent reads (always present). */
  text: string;
  /** shared/src/mcp.ts output type, returned as structuredContent when enabled (LINORA_MCP_STRUCTURED=1). */
  structured?: Record<string, unknown>;
  /** PNG for render. */
  image?: { data: string; mimeType: string };
}

export type Args = Record<string, unknown>;
export type ToolFn = (s: AgentSession, args: Args) => Promise<ToolOutput>;

export function fmtRejected(r: SendResult['rejected'], max = 20): string {
  if (!r.length) return '';
  const lines = r.slice(0, max).map((x) => `  [${x.index}]${x.id ? ' ' + x.id : ''} ${x.reason}: ${x.hint}`);
  if (r.length > max) lines.push(`  +${r.length - max} more`);
  return `\nrejected ${r.length}:\n${lines.join('\n')}`;
}

export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);
export const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
