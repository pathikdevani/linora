// The DocQueries implementation the handlers use: WP-A's docQueries from packages/doc (find, outline,
// summary, toSvg). The doc worker adds only the HTTP shaping around it (doc-workers.md).
import { docQueries } from '@linorahq/doc';
import type { DocQueries } from '@linorahq/shared';

export let queries: DocQueries = docQueries;

/** Tests only: swaps the implementation (e.g. a find that never ends, to exercise the wall-clock guard). */
export function useQueries(q: DocQueries): () => void {
  const prev = queries;
  queries = q;
  return () => {
    queries = prev;
  };
}
