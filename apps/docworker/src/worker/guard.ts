// Per-request wall-clock guard for synchronous query work (SR-01, ADR 0704). JavaScript cannot be interrupted
// by a timer, so the guarded function runs through a vm Script with `timeout`: V8 terminates whatever JS is
// running (loops, regex execution, functions from this realm called inside) once the timeout passes, and the
// call throws QueryTimeout. Cost: ~0.12 ms per call (node starts a watchdog thread per call), measured on an M4 Pro.
//
// Two V8 constraints shape this module:
// - The vm context must exist BEFORE `--enable-experimental-regexp-engine` is set at runtime: creating any vm
//   context after that flag is a V8 fatal error (Check failed: IsCompatibleCode, in
//   InitializeGlobal_regexp_linear_flag; Node 26.4). regex.ts therefore calls `prepareGuard()` before it sets
//   the flag, and nothing in the worker may call vm.createContext later.
// - A terminated call can stop anywhere. That is safe only for code that does not mutate shared state midway:
//   the query functions of packages/doc only read the Doc (no lazy caches), so guarded work must stay read-only.

import { createContext, Script, type Context } from 'node:vm';

export class QueryTimeout extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`query exceeded its ${timeoutMs} ms budget`);
    this.name = 'QueryTimeout';
    this.timeoutMs = timeoutMs;
  }
}

let ctx: (Context & { job: (() => unknown) | null }) | null = null;
let script: Script | null = null;

/** Creates the watchdog context. Idempotent; must run before the linear-regex V8 flag is set. */
export function prepareGuard(): void {
  if (ctx) return;
  ctx = createContext({ job: null }) as Context & { job: (() => unknown) | null };
  script = new Script('job()', { filename: 'linora-query-guard' });
}

/**
 * Runs `fn` synchronously and cuts it off after `timeoutMs` (QueryTimeout). `timeoutMs <= 0` runs it unguarded.
 * Not re-entrant: a guarded function must not call guarded() itself.
 */
export function guarded<T>(fn: () => T, timeoutMs: number): T {
  if (!(timeoutMs > 0)) return fn();
  if (!ctx || !script) throw new Error('prepareGuard() was not called before the first guarded query');
  if (ctx.job !== null) throw new Error('guarded() is not re-entrant');
  ctx.job = fn;
  try {
    return script.runInContext(ctx, { timeout: timeoutMs, breakOnSigint: false }) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new QueryTimeout(timeoutMs);
    throw err;
  } finally {
    ctx.job = null;
  }
}
