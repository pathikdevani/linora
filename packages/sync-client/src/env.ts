// Runtime services the sync client needs beyond ES2022 (timers, clock, WebSocket, fetch). Reached through
// globalThis with local types, because the package typechecks without DOM or Node typings (ADR 0002).
// Every consumer takes them as injectable options, so tests drive a simulated clock and sockets.

/** Timers and a monotonic clock in milliseconds. */
export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

interface GlobalEnv {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  performance?: { now(): number };
  WebSocket?: new (url: string, protocols: string[]) => SocketLike;
  fetch?: FetchLike;
}

const G = globalThis as unknown as GlobalEnv;

export const realTimers: Timers = {
  setTimeout: (fn, ms) => G.setTimeout(fn, ms),
  clearTimeout: (h) => G.clearTimeout(h),
  now: () => (G.performance ? G.performance.now() : Date.now()),
};

/** The subset of the browser/Node WebSocket API the connection uses. */
export interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type SocketFactory = (url: string, protocols: string[]) => SocketLike;

export const SOCKET_OPEN = 1;

export function defaultSocketFactory(): SocketFactory {
  const WS = G.WebSocket;
  if (!WS) throw new Error('no global WebSocket in this runtime; pass a socket factory');
  return (url, protocols) => new WS(url, protocols);
}

/** The subset of fetch the client uses (snapshot download). */
export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}
export type FetchLike = (url: string, init?: { method?: string; credentials?: string; cache?: string; headers?: Record<string, string> }) => Promise<FetchResponseLike>;

export function defaultFetch(): FetchLike {
  const f = G.fetch;
  if (!f) throw new Error('no global fetch in this runtime; pass a fetch function');
  return (url, init) => f(url, init);
}
