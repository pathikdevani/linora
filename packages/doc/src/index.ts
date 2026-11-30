// @linorahq/doc: the headless document core (docs/architecture/document-core.md). ES2022 only.
// Subpath entries for tiers that may not load a whole document (ADR 0002, tools/check-deps.mjs):
//   @linorahq/doc/scan          ScanBatch + createBatchScan        (realtime gateway)
//   @linorahq/doc/struct-index  StructIndex factory                (realtime room owner)
//   @linorahq/doc/structure     structure-section codec            (realtime, compactor)
//   @linorahq/doc/json          JSON <-> op helpers                (API, MCP)
//   @linorahq/doc/keys          fractional keys                    (API, MCP)
//   @linorahq/doc/empty         empty page snapshot/structure      (API)
//   @linorahq/doc/inverse       inverse-op + block helpers         (MCP)
//   @linorahq/doc/text          TextMeasurer, zero-alloc line breaking, metrics (MCP, engine)
//   @linorahq/doc/gen           bench/test generators (editor perf panel, tools/bench)
//   @linorahq/doc/fonts/*       bundled Inter (woff2 for the engine atlas, ttf for resvg)

import type { DocFactory, PageId } from '@linorahq/shared';
import { Doc, type DocOptions } from './doc.ts';

/** Empty page document containing only the root (id 0, PAGE). */
export function createDoc(pageId: PageId, opts?: DocOptions): Doc {
  return Doc.empty(pageId, opts);
}

/** Decodes a canonical snapshot (uncompressed bytes); throws CodecError when malformed. */
export function decodeSnapshot(pageId: PageId, bytes: Uint8Array, opts?: DocOptions): Doc {
  return Doc.decode(pageId, bytes, opts);
}

export const docFactory: DocFactory = { create: createDoc, decodeSnapshot };

export { Doc, CodecError, blockHasDuplicateIds, translated, type DocOptions } from './doc.ts';
export { scanBatch, createBatchScan, trimBatchScan } from './scan.ts';
export { structIndexFactory } from './structIndex.ts';
export { decodeStructure, decodeStructureHeader, encodeStructureOf, loadTombstones, writeStructure, StructureError, type Structure } from './codec/structure.ts';
export { readSnapshotHeader, SNAPSHOT_FORMAT, type SnapshotHeader } from './codec/snapshot.ts';
export { encodeBlock, decodeBlock, blockRoots, validateBlock, type BlockNode } from './codec/block.ts';
export { keyBetween, nKeysBetween, isValidKey, writeSequentialKey, KeyError } from './keys.ts';
export { jsonOpsToOps, opsToJson, propsFromJson, propsToJson, rejectReasonName, rejectionHint, JsonOpError } from './json.ts';
export { inverseOfCreates, inverseOfSet, inverseOfTransform, restoreSubtree, inverseBatch } from './inverse.ts';
export { emptyPageSnapshot, emptyPageStructure } from './empty.ts';
export { TOMBSTONE_RETAIN_SEQS, MAX_TOMBSTONES_PER_PAGE, MAX_BATCH_EXTRAS } from './rules.ts';
export { docQueries, MAX_SVG_NODES, MAX_SVG_CHARS, MAX_SVG_TEXT_CHARS, MIN_PX, QueryError, checkNameRegex, compileNameRegex, REGEX_INPUT_CHARS } from './query/index.ts';
export { createTextMeasurer, forEachLine, wrapLines, textWidth, bytesWidth, advanceUnits, lineHeightPx, AUTO_LINE_HEIGHT, FONT_METRICS } from './text/measure.ts';
export { generateShapes, generateSite, GenBlockWriter, type ShapeMix, type ShapesOptions, type GenResult, type SiteOptions, type SiteResult } from './gen/index.ts';
