// Canonical page snapshot framing (document-core.md#snapshot-format):
//   snapshot = magic "CFPS" format:u16(1) rulesVersion:u16 seq:varuint nodeCount:varuint block
// The block (codec/block.ts) holds every live node in pre-order with props in prop-id order and
// default values omitted, so equal states give equal bytes. Tombstones are not part of it (ADR 0101).

import { Cursor } from '../bytes.ts';

export const SNAPSHOT_MAGIC = new Uint8Array([0x43, 0x46, 0x50, 0x53]); // "CFPS"
export const SNAPSHOT_FORMAT = 1;

export interface SnapshotHeader {
  format: number;
  rulesVersion: number;
  seq: number;
  nodeCount: number;
  /** Byte offset of the node block. */
  blockStart: number;
}

/** Reads the header without decoding nodes; null when the bytes are not a CFPS snapshot. */
export function readSnapshotHeader(bytes: Uint8Array): SnapshotHeader | null {
  const c = new Cursor().reset(bytes, 0, bytes.length);
  for (let i = 0; i < 4; i++) if (c.u8() !== SNAPSHOT_MAGIC[i]) return null;
  const format = c.u8() | (c.u8() << 8);
  const rulesVersion = c.u8() | (c.u8() << 8);
  const seq = c.varuint();
  const nodeCount = c.varuint();
  if (c.err) return null;
  return { format, rulesVersion, seq, nodeCount, blockStart: c.pos };
}
