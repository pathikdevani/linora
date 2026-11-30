// Typed client for the public /v1 API (shared/src/api.ts is the single source of routes and types).
// Session cookie + double-submit CSRF on every mutating call: the X-CSRF-Token response header (signup,
// login and GET /v1/me return it) is preferred; the cookie is the fallback, `__Host-linora_csrf` in production
// (Secure, host-only) or `linora_csrf` in development (SR-23). 401 sends the app to the login screen.

import { API, apiPath, type ApiBody, type ApiErrorCode, type ApiResponse, type ApiRoute } from '@linorahq/shared';

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode | 'network';
  readonly fields: Record<string, string> | undefined;
  constructor(status: number, code: ApiErrorCode | 'network', message: string, fields?: Record<string, string>) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

/** The server did not answer like the API (no backend running: offline demo mode). */
export class ServerUnavailable extends Error {}

type Params = Record<string, string>;
type Query = Record<string, string | number | boolean | undefined>;

export class HttpApi {
  readonly base: string;
  private csrf: string | null = null;
  /** Called on a 401 from any route except the login/signup/me probes. */
  onUnauthorized: () => void = () => {};

  constructor(base = '') {
    this.base = base;
  }

  async call<R extends ApiRoute>(route: R, params: Params = {}, body?: ApiBody<R>, query?: Query): Promise<ApiResponse<R>> {
    const def = API[route];
    let url = this.base + apiPath(route, params);
    if (query) {
      const qs = Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
      if (qs.length) url += `?${qs.join('&')}`;
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (def.method !== 'GET') {
      const token = this.csrf ?? csrfFromCookies(document.cookie);
      if (token) headers['X-CSRF-Token'] = token;
    }
    let res: Response;
    try {
      res = await fetch(url, { method: def.method, credentials: 'include', headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (err) {
      throw new ServerUnavailable((err as Error).message);
    }
    const csrf = res.headers.get('X-CSRF-Token');
    if (csrf) this.csrf = csrf;
    const isJson = (res.headers.get('Content-Type') ?? '').includes('application/json');
    if (!isJson && (res.status === 404 || res.status >= 500 || res.ok)) {
      if (res.status === 204) return undefined as ApiResponse<R>;
      throw new ServerUnavailable(`no API at ${url} (${res.status})`);
    }
    if (res.status === 204) return undefined as ApiResponse<R>;
    const data = (await res.json()) as unknown;
    if (!res.ok) {
      const e = data as { error?: ApiErrorCode; message?: string; fields?: Record<string, string> };
      const err = new ApiError(res.status, e.error ?? 'internal', e.message ?? res.statusText, e.fields);
      if (res.status === 401 && route !== 'login' && route !== 'signup' && route !== 'me') this.onUnauthorized();
      throw err;
    }
    return data as ApiResponse<R>;
  }

  /** POST /v1/realtime/token for one file (used by the sync client on connect and before expiry). */
  async realtimeToken(fileId: string): Promise<{ token: string; url: string; expiresAt: string }> {
    try {
      return await this.call('realtimeToken', {}, { fileId });
    } catch (err) {
      // the sync client stops reconnecting on 401/403
      if (err instanceof ApiError) throw Object.assign(new Error(err.message), { status: err.status });
      throw err;
    }
  }
}

/** CSRF token from a Cookie header string: the production `__Host-linora_csrf`, else the development `linora_csrf`. */
export function csrfFromCookies(cookie: string): string | null {
  for (const name of ['__Host-linora_csrf', 'linora_csrf']) {
    for (const part of cookie.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === name) {
        const v = part.slice(i + 1).trim();
        if (v) return decodeURIComponent(v);
      }
    }
  }
  return null;
}

/** Human message for a failed call. */
export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.fields) return Object.values(err.fields)[0] ?? err.message;
    switch (err.code) {
      case 'invalid_credentials':
        return 'Wrong email or password.';
      case 'email_taken':
        return 'An account with this email already exists.';
      case 'forbidden':
        return 'You do not have access to this.';
      case 'not_found':
        return 'Not found.';
      case 'rate_limited':
        return 'Too many attempts. Try again in a minute.';
      default:
        return err.message || 'Something went wrong.';
    }
  }
  if (err instanceof ServerUnavailable) return 'The server is not reachable.';
  return (err as Error)?.message ?? 'Something went wrong.';
}
