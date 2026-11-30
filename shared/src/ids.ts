// Identifiers. See docs/decisions/0004-node-ids-and-property-model.md.
//
// NodeId: a 53-bit safe integer = clientId * 2^29 + counter. The server hands every connection a
// clientId that is unique within the file (files.next_client_id); the client allocates counters
// locally, so ids are created offline with no round trip and never collide. Numbers (not strings)
// keep the in-memory cost at 8 bytes per node (Float64Array column) and ~4-6 bytes on the wire.
// The external (MCP / JSON / URL) form is "client:counter", like Figma's "12:345".

export type NodeId = number;

export const CLIENT_BITS = 24;
export const COUNTER_BITS = 29;
export const CLIENT_LIMIT = 2 ** CLIENT_BITS; // 16,777,216 connections per file lifetime
export const COUNTER_LIMIT = 2 ** COUNTER_BITS; // 536,870,912 nodes per connection
/** clientId 0 is reserved for nodes the server creates itself (page roots, templates). */
export const SYSTEM_CLIENT = 0;
/** Every page document has exactly one root node (kind PAGE) with this id. It cannot be deleted or moved. */
export const ROOT_ID: NodeId = 0;

export function makeNodeId(client: number, counter: number): NodeId {
  if (!(client >= 0 && client < CLIENT_LIMIT && Number.isInteger(client))) throw new RangeError(`bad clientId ${client}`);
  if (!(counter >= 0 && counter < COUNTER_LIMIT && Number.isInteger(counter))) throw new RangeError(`bad counter ${counter}`);
  return client * COUNTER_LIMIT + counter;
}

export function clientOf(id: NodeId): number {
  return Math.floor(id / COUNTER_LIMIT);
}

export function counterOf(id: NodeId): number {
  return id % COUNTER_LIMIT;
}

export function isNodeId(v: unknown): v is NodeId {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** "12:345" */
export function formatNodeId(id: NodeId): string {
  return `${clientOf(id)}:${counterOf(id)}`;
}

/** Parses "12:345" (or a plain non-negative integer string). Returns null when malformed. */
export function parseNodeId(s: string): NodeId | null {
  const m = /^(\d{1,8}):(\d{1,9})$/.exec(s.trim());
  if (m) {
    const c = Number(m[1]);
    const n = Number(m[2]);
    return c < CLIENT_LIMIT && n < COUNTER_LIMIT ? c * COUNTER_LIMIT + n : null;
  }
  if (/^\d{1,16}$/.test(s.trim())) {
    const v = Number(s);
    return Number.isSafeInteger(v) ? v : null;
  }
  return null;
}

/** Database row ids (users, projects, files, pages, tokens) are UUID strings. */
export type Uuid = string;
export type UserId = Uuid;
export type ProjectId = Uuid;
export type FileId = Uuid;
export type PageId = Uuid;
export type TokenId = Uuid;

/** Per-page server sequence number. Strictly increasing by one per accepted batch; 0 = empty page. */
export type Seq = number;
/** Per-connection batch counter chosen by the client (dedupes resends after reconnect). */
export type ClientSeq = number;
