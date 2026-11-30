// Memory estimate of a materialized page (ADR 0706, large-page pool). One formula shared by the doc worker's
// LRU admission and the API's pool routing, so the API sends a page to the large-memory pool exactly when a
// regular worker would refuse it or let it crowd out every other page.
//   - The decoded doc is ~1.47x the raw snapshot and the raw buffer lives until decode ends: 2.5x raw.
//   - Change feed and ring: ~8 B per node.
//   - Journal tail not yet compacted: each op-list byte grows the doc by about the same factor as a raw byte.

export const ESTIMATE_PER_RAW_BYTE = 2.5;
export const ESTIMATE_PER_NODE = 8;
export const ESTIMATE_PER_TAIL_BYTE = 2.5;

export interface PageSizeInputs {
  /** page_snapshots.raw_bytes of the newest snapshot. */
  rawBytes: number;
  /** pages.node_count / page_snapshots.node_count (as of the snapshot). */
  nodeCount: number;
  /** pages.tail_bytes (journal not yet compacted; may be briefly negative, ADR 0705). */
  tailBytes?: number;
}

/** Bytes a doc worker reserves to load the page. */
export function estimatePageBytes(p: PageSizeInputs): number {
  return Math.ceil(p.rawBytes * ESTIMATE_PER_RAW_BYTE + p.nodeCount * ESTIMATE_PER_NODE + Math.max(0, p.tailBytes ?? 0) * ESTIMATE_PER_TAIL_BYTE);
}

/** Internal response header: the doc worker refused the page because it exceeds its memory cap. */
export const PAGE_TOO_LARGE_HEADER = 'x-linora-page-too-large';
