// The API's only bridge to document semantics. ADR 0002: @linorahq/api may import exactly @linorahq/doc/json, /keys
// and /empty. These are pure helpers; the API never loads or validates a document. Values, ranges, kinds,
// keys and structure are checked by the realtime pipeline (ScanBatch + StructIndex), the one authority, so
// HTTP and WebSocket batches get identical verdicts.

import { ByteWriter, writeOps, type JsonOp, type Op } from '@linorahq/shared';
import { JsonOpError, jsonOpsToOps } from '@linorahq/doc/json';
import { fail } from './http.ts';

export { keyBetween as pageKeyBetween } from '@linorahq/doc/keys';
export { emptyPageSnapshot, emptyPageStructure } from '@linorahq/doc/empty';
export { rejectReasonName, rejectionHint } from '@linorahq/doc/json';

/**
 * Schema-validated JSON ops -> codec.ts op list (n:varuint op*n), plus the decoded ops (for rejection
 * hints). A shape error (unknown prop, wrong value type, bad id) is a 400 naming the op.
 */
export function jsonOpsToBinary(json: readonly JsonOp[]): { bytes: Uint8Array; ops: Op[] } {
  let ops: Op[];
  try {
    ops = jsonOpsToOps(json);
  } catch (err) {
    if (err instanceof JsonOpError) {
      const path = `$.ops[${err.index}]`;
      throw fail.badRequest(`${path}: ${err.message}`, { [path]: err.message });
    }
    throw err;
  }
  const w = new ByteWriter(64 + json.length * 24);
  writeOps(w, ops);
  return { bytes: w.finish(), ops };
}
