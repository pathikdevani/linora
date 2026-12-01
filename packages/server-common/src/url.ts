// Slash trimming for configured URLs, endpoints and key prefixes. A character scan, not a regex: /\/+$/ on
// V8's backtracking engine retries every run of '/' that is not at the end, which is quadratic in its length.

const SLASH = 0x2f;

/** `s` without trailing '/' ("http://a/b//" -> "http://a/b"). Linear time. */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === SLASH) end--;
  return end === s.length ? s : s.slice(0, end);
}

/** `s` without leading or trailing '/' ("//a/b/" -> "a/b"). Linear time. */
export function trimSlashes(s: string): string {
  let start = 0;
  while (start < s.length && s.charCodeAt(start) === SLASH) start++;
  return trimTrailingSlashes(s.slice(start));
}
