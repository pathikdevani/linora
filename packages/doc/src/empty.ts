// Canonical bytes of an empty page (root only), for the API's createFile/createPage. Equal to
// createDoc(pageId).encodeSnapshot() / .encodeStructure() (tested). Tiny and side-effect free.

import { DOC_RULES_VERSION, NodeKind } from '@linorahq/shared';
import { Writer } from './bytes.ts';
import { BLOCK_VERSION } from './codec/block.ts';
import { SNAPSHOT_FORMAT, SNAPSHOT_MAGIC } from './codec/snapshot.ts';
import { writeStructure } from './codec/structure.ts';

/** Uncompressed canonical snapshot of an empty page at seq 0. */
export function emptyPageSnapshot(): Uint8Array {
  const w = new Writer(32);
  w.raw(SNAPSHOT_MAGIC);
  w.u16(SNAPSHOT_FORMAT);
  w.u16(DOC_RULES_VERSION);
  w.varuint(0); // seq
  w.varuint(1); // nodeCount
  // block: version, n = 1, rootParent = 0, id 0, kind PAGE, parent ref 0, empty key, no columns
  w.u8(BLOCK_VERSION);
  w.varuint(1);
  w.varuint(0);
  w.varuint(0);
  w.u8(NodeKind.PAGE);
  w.varuint(0);
  w.varuint(0);
  w.varuint(0);
  return w.finish();
}

/** Uncompressed structure section of an empty page at seq 0. */
export function emptyPageStructure(): Uint8Array {
  return writeStructure(0, new Float64Array([0]), new Int32Array([-1]), new Uint8Array([NodeKind.PAGE]), 1, new Float64Array(0), new Uint32Array(0), 0);
}
