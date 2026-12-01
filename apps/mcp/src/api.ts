// Typed REST client for the public /v1 API, driven by the shared route table (shared/src/api.ts). The MCP
// adapter's only HTTP path: every call carries the agent's PAT as a bearer token. Failures become
// ToolErrors whose hints tell the agent what to do (re-list ids, ask for access, retry later).

import { API, SNAPSHOT_SEQ_HEADER, apiPath, type ApiBody, type ApiQuery, type ApiResponse, type ApiRoute, type RouteDef } from '@linorahq/shared';
import { trimTrailingSlashes } from './config.ts';
import { ToolError } from './errors.ts';

export interface ApiClientOptions {
  /** Request timeout (ms). */
  timeoutMs?: number;
  /** Max total wait for 503/429 retries (ms). Read-your-writes (`minSeq`) waits answer 503 + Retry-After. */
  retryBudgetMs?: number;
  fetch?: typeof fetch;
  userAgent?: string;
}

export interface BinaryResponse {
  bytes: Uint8Array;
  contentType: string;
  seq: number | null;
}

type Params = Record<string, string>;

const MUTATING_HINT = 'editing needs the editor role on the project and a PAT with the files:write scope';

export class ApiClient {
  readonly base: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly retryBudgetMs: number;
  private readonly doFetch: typeof fetch;
  private readonly userAgent: string;
  /** Requests made (bench/tests). */
  requests = 0;
  /**
   * Hosted transport: the agent's address chain, sent as X-Forwarded-For so the API's per-IP limits see the
   * agent rather than the MCP host (the API honours it when it trusts this hop, LINORA_TRUST_PROXY).
   */
  forwardedFor: string | null = null;

  constructor(base: string, token: string, opts: ApiClientOptions = {}) {
    this.base = trimTrailingSlashes(base);
    this.token = token;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.retryBudgetMs = opts.retryBudgetMs ?? 6_000;
    this.doFetch = opts.fetch ?? fetch;
    this.userAgent = opts.userAgent ?? 'linora-mcp/0.1';
  }

  /** JSON route call. `query` for GET routes, `body` for the rest. */
  async call<R extends ApiRoute>(route: R, params: Params = {}, req: { body?: ApiBody<R>; query?: ApiQuery<R> } = {}): Promise<ApiResponse<R>> {
    const res = await this.send(route, params, req);
    if (res.status === 204) return undefined as ApiResponse<R>;
    return (await res.json()) as ApiResponse<R>;
  }

  /** Binary route call (render, snapshot). */
  async binary<R extends ApiRoute>(route: R, params: Params = {}, query?: ApiQuery<R>): Promise<BinaryResponse> {
    const res = await this.send(route, params, { query });
    const seqHeader = res.headers.get(SNAPSHOT_SEQ_HEADER);
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      seq: seqHeader === null ? null : Number(seqHeader),
    };
  }

  private async send(route: ApiRoute, params: Params, req: { body?: unknown; query?: unknown }): Promise<Response> {
    const def = API[route];
    let url = this.base + apiPath(route, params);
    if (req.query && typeof req.query === 'object') {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(req.query as Record<string, unknown>)) if (v !== undefined && v !== null) qs.set(k, String(v));
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, accept: 'application/json, image/png, image/svg+xml, */*', 'user-agent': this.userAgent };
    if (this.forwardedFor) headers['x-forwarded-for'] = this.forwardedFor;
    let body: string | undefined;
    if (req.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(req.body);
    }
    const deadline = Date.now() + this.retryBudgetMs;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      this.requests++;
      try {
        res = await this.doFetch(url, { method: def.method, headers, body, signal: AbortSignal.timeout(this.timeoutMs) });
      } catch (err) {
        const e = err as Error;
        if (e.name === 'TimeoutError') throw new ToolError('timeout', `${route} took longer than ${this.timeoutMs} ms`, 'retry; ask for fewer rows (limit, depth) if it repeats');
        throw new ToolError('unreachable', `cannot reach the API at ${this.base} (${e.message})`, 'check LINORA_URL and that the API service is running');
      }
      if (res.ok) return res;
      if ((res.status === 503 || res.status === 429) && attempt < 8) {
        const ra = Number(res.headers.get('retry-after'));
        const waitMs = Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 250 * (attempt + 1), 2000);
        if (Date.now() + waitMs < deadline) {
          await res.body?.cancel();
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
      }
      throw await toToolError(route, res);
    }
  }
}

async function toToolError(route: ApiRoute, res: Response): Promise<ToolError> {
  let code = 'internal';
  let message = `${route} failed (HTTP ${res.status})`;
  let fields: Record<string, string> | undefined;
  try {
    const j = (await res.json()) as { error?: string; message?: string; fields?: Record<string, string> };
    if (j.error) code = j.error;
    if (j.message) message = j.message;
    fields = j.fields;
  } catch {
    // non-JSON body
  }
  const fieldText = fields ? ` (${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('; ')})` : '';
  const def: RouteDef = API[route];
  const mutating = def.method !== 'GET' && def.scope === 'files:write';
  switch (res.status) {
    case 400:
      return new ToolError('bad_request', message + fieldText, 'fix the named argument; ids come from earlier results (list_*, find_nodes, get_outline)');
    case 401:
      return new ToolError('unauthorized', message, 'the personal access token is invalid, expired or revoked: create a new one (POST /v1/tokens) and update LINORA_TOKEN or the Authorization header');
    case 403:
      return new ToolError(mutating ? 'read_only' : 'forbidden', message, mutating ? MUTATING_HINT : 'this token or role may not do that; ask a project owner for access');
    case 404:
      return new ToolError('not_found', message, 'the id is unknown or not visible to this token: get valid ids from list_projects / list_files / list_pages');
    case 409:
      return new ToolError('conflict', message + fieldText, 're-read the current state and retry');
    case 413:
      return new ToolError('too_large', message, 'split the request into smaller calls');
    case 429:
      return new ToolError('rate_limited', message, 'wait a few seconds; batch more work into each call');
    case 503:
      return new ToolError('unavailable', message, API[route].tier === 'docworker' ? 'the query tier (doc workers) is busy or not running; retry in a few seconds' : 'the service is busy; retry in a few seconds');
    default:
      return new ToolError(code, message + fieldText, 'retry; if it repeats, report it');
  }
}
