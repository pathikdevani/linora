// ReDoS guard for `nameRegex` (SR-01, ADR 0702 amended by 0704). find() (packages/doc) compiles nameRegex ONLY
// with V8's linear-time engine (the 'l' flag) and never runs a backtracking regex. The engine needs
// `--enable-experimental-regexp-engine`, set here at startup with v8.setFlagsFromString (it is not allowed in
// NODE_OPTIONS). checkRegex compiles exactly the RegExp find() executes, so a pattern is accepted only if the
// linear engine can run it: backreferences, lookaround, inline flags and large counted repetition are refused.
// Linear time is not the whole fix (~20 us per 256-char name): the worker also passes a time budget to find()
// and runs every query under a wall-clock guard (worker/guard.ts).

import { setFlagsFromString } from 'node:v8';
import { checkNameRegex, compileNameRegex as compileInDoc } from '@linorahq/doc';
import { prepareGuard } from '../worker/guard.ts';

let enabled = false;

export function enableLinearRegexFallback(): void {
  if (enabled) return;
  // The guard's vm context must exist before the flag is set (a vm context created afterwards crashes V8).
  prepareGuard();
  setFlagsFromString('--enable-experimental-regexp-engine');
  setFlagsFromString('--enable-experimental-regexp-engine-on-excessive-backtracks');
  enabled = true;
}

/** The exact RegExp find() runs for `nameRegex` (packages/doc's own compile: linear engine). Throws when unsupported. */
export function compileNameRegex(src: string): RegExp {
  if (!enabled) enableLinearRegexFallback();
  return compileInDoc(src);
}

/** Null when `src` is acceptable, else the reason (for a 400 `fields.nameRegex`). Same rule as find() itself. */
export function checkRegex(src: string): string | null {
  if (!enabled) enableLinearRegexFallback();
  return checkNameRegex(src);
}
