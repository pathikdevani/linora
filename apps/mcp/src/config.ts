// MCP adapter configuration from env (.env.example "MCP adapter"). No secrets are required to start the
// HTTP transport (each request brings its own PAT); stdio needs LINORA_TOKEN.

export interface McpConfig {
  transport: 'stdio' | 'http';
  /** API origin, e.g. http://localhost:8787 (no trailing slash). */
  apiUrl: string;
  /** stdio only: the agent's personal access token ("linora_pat_..."). */
  token: string;
  /** http only. */
  port: number;
  host: string;
  /** Also return structuredContent (programmatic clients). Default: text only, to save agent context. */
  structured: boolean;
  /** http only: overrides of the host's capacity defaults (http.ts HTTP_DEFAULTS); unset = default. */
  maxBodyBytes?: number;
  maxSessions?: number;
  maxSessionsPerToken?: number;
  /** Proxy hops in front of this host whose X-Forwarded-For entries are trusted (like the API's LINORA_TRUST_PROXY). */
  trustProxy?: number;
  /**
   * WebSocket origin (ws[s]://host[:port]) used instead of the one in the realtime token's url, for an adapter
   * that cannot reach the browser-facing LINORA_REALTIME_URL (e.g. inside Docker: ws://edge:8080). ADR 0604.
   */
  realtimeUrl?: string;
  /** Longest wait for the realtime connection and page join in open_page (ms). */
  joinTimeoutMs?: number;
}

export const DEFAULT_MCP_PORT = 8789;

/** `s` without trailing '/'. A character scan: /\/+$/ backtracks quadratically over long runs of '/'. */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x2f) end--;
  return end === s.length ? s : s.slice(0, end);
}

export class McpConfigError extends Error {}

export function loadMcpConfig(env: Record<string, string | undefined> = process.env): McpConfig {
  const problems: string[] = [];
  const transport = (env.LINORA_MCP_TRANSPORT ?? 'stdio').trim().toLowerCase();
  if (transport !== 'stdio' && transport !== 'http') problems.push(`LINORA_MCP_TRANSPORT must be "stdio" or "http" (got "${transport}")`);
  const apiUrl = trimTrailingSlashes((env.LINORA_URL ?? 'http://localhost:8787').trim());
  try {
    const u = new URL(apiUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') problems.push('LINORA_URL must be an http(s) URL');
  } catch {
    problems.push(`LINORA_URL is not a URL: "${apiUrl}"`);
  }
  const token = (env.LINORA_TOKEN ?? '').trim();
  if (transport === 'stdio' && !token) problems.push('LINORA_TOKEN is required for stdio: create a personal access token (POST /v1/tokens, scopes files:read + files:write) and set LINORA_TOKEN=linora_pat_...');
  const port = Number(env.LINORA_MCP_PORT ?? DEFAULT_MCP_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) problems.push('LINORA_MCP_PORT must be an integer 0..65535');
  const host = (env.LINORA_MCP_HOST ?? '127.0.0.1').trim();
  const structured = /^(1|true|yes)$/i.test((env.LINORA_MCP_STRUCTURED ?? '').trim());
  const int = (name: string, min: number, max: number): number | undefined => {
    const raw = env[name]?.trim();
    if (!raw) return undefined;
    const v = Number(raw);
    if (!Number.isInteger(v) || v < min || v > max) problems.push(`${name} must be an integer ${min}..${max} (got "${raw}")`);
    return v;
  };
  const limits = {
    maxBodyBytes: int('LINORA_MCP_MAX_BODY_BYTES', 64 * 1024, 16 * 1024 * 1024),
    maxSessions: int('LINORA_MCP_MAX_SESSIONS', 1, 100_000),
    maxSessionsPerToken: int('LINORA_MCP_SESSIONS_PER_TOKEN', 1, 1000),
    trustProxy: int('LINORA_MCP_TRUST_PROXY', 0, 10),
    joinTimeoutMs: int('LINORA_MCP_JOIN_TIMEOUT_MS', 1000, 120_000),
  };
  const realtimeRaw = trimTrailingSlashes((env.LINORA_MCP_REALTIME_URL ?? '').trim());
  let realtimeUrl: string | undefined;
  if (realtimeRaw) {
    try {
      const u = new URL(realtimeRaw);
      if (u.protocol !== 'ws:' && u.protocol !== 'wss:') problems.push(`LINORA_MCP_REALTIME_URL must be a ws:// or wss:// origin (got "${realtimeRaw}")`);
      else if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) problems.push(`LINORA_MCP_REALTIME_URL must be an origin only, like ws://edge:8080 (got "${realtimeRaw}")`);
      else realtimeUrl = u.origin;
    } catch {
      problems.push(`LINORA_MCP_REALTIME_URL is not a URL: "${realtimeRaw}"`);
    }
  }
  if (problems.length) throw new McpConfigError(problems.join('\n'));
  return { transport: transport as 'stdio' | 'http', apiUrl, token, port, host, structured, ...limits, ...(realtimeUrl ? { realtimeUrl } : {}) };
}
