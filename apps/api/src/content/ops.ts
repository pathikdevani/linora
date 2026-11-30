// POST .../ops: HTTP op batches through the realtime pipeline (api.md "The op pipeline"). JSON bodies are
// schema-validated and converted to the binary op list; `application/vnd.linora.ops` bodies (codec.ts op
// list) pass through untouched, with the grant/seq in X-Linora-Client-Grant / X-Linora-Client-Seq. Verdicts come
// from the realtime ACK, so they are the same as for the same ops sent over a WebSocket.

import { ByteReader, MAX_MESSAGE_BYTES, readOps, type Op } from '@linorahq/shared';
import { grantOf, principalOf, type Handlers } from '../context.ts';
import { jsonOpsToBinary, rejectReasonName, rejectionHint } from '../doc-interop.ts';
import { fail, isMediaType } from '../http.ts';

export const OPS_BINARY_TYPE = 'application/vnd.linora.ops';
export const CLIENT_GRANT_HEADER = 'x-linora-client-grant';
export const CLIENT_SEQ_HEADER = 'x-linora-client-seq';

const SEQ_RE = /^[1-9]\d{0,15}$/;

export const opsHandlers: Handlers<'applyOps'> = {
  async applyOps(ctx) {
    const p = principalOf(ctx);
    const g = grantOf(ctx);
    const { app, params } = ctx;
    if (!(await app.access.pageInFile(params.pageId, params.fileId, ctx.now))) throw fail.notFound();
    let ops: Uint8Array;
    let decoded: Op[] | null = null;
    let count: number;
    let clientGrant: string | undefined;
    let clientSeq: number | undefined;
    if (isMediaType(ctx.req.headers['content-type'], OPS_BINARY_TYPE)) {
      const raw = ctx.raw;
      if (!raw || raw.length === 0) throw fail.badRequest('empty op batch');
      if (raw.length > MAX_MESSAGE_BYTES) throw fail.tooLarge(`binary batches are limited to ${MAX_MESSAGE_BYTES} bytes`);
      ops = raw;
      count = readVarUint(raw);
      const gh = ctx.req.headers[CLIENT_GRANT_HEADER];
      const sh = ctx.req.headers[CLIENT_SEQ_HEADER];
      if (typeof gh === 'string' && gh) clientGrant = gh;
      if (typeof sh === 'string') {
        if (!SEQ_RE.test(sh)) throw fail.badRequest(`${CLIENT_SEQ_HEADER} must be a positive integer`);
        clientSeq = Number(sh);
      }
    } else {
      // JSON bodies were parsed and validated against ApplyOpsReq by the router.
      const body = ctx.body;
      ({ bytes: ops, ops: decoded } = jsonOpsToBinary(body.ops));
      count = body.ops.length;
      clientGrant = body.clientGrant;
      clientSeq = body.clientSeq;
    }
    if (clientGrant !== undefined && clientSeq === undefined) throw fail.badRequest('clientSeq is required with clientGrant (it orders and dedupes your batches)');
    if (clientSeq !== undefined && clientGrant === undefined) throw fail.badRequest('clientSeq needs a clientGrant (POST .../client-ids): idempotency is per clientId');
    const ack = await app.realtime.submit(p, { ...g, fileId: params.fileId }, { pageId: params.pageId, ops, clientGrant, clientSeq });
    if (ack.rejected.length && !decoded) decoded = decodeForHints(ops);
    return {
      seq: ack.seq,
      applied: count - ack.rejected.length,
      rejected: ack.rejected.map((r) => ({ index: r.index, reason: rejectReasonName(r.reason), hint: rejectionHint(r.reason, decoded?.[r.index]) })),
    };
  },
};

/**
 * Binary bodies over this are never decoded for hints (SR-14): a 4 MiB DELETE of ~4M ids would become a
 * multi-million-element JS array outside the body budget. Their rejections get the reason-only hint.
 */
export const HINT_DECODE_MAX_BYTES = 256 * 1024;

/** Binary bodies are decoded only when something was rejected, to enrich the hints, and only when small. */
export function decodeForHints(bytes: Uint8Array): Op[] | null {
  if (bytes.length > HINT_DECODE_MAX_BYTES) return null;
  try {
    return readOps(new ByteReader(bytes));
  } catch {
    return null;
  }
}

/** Op count prefix of a codec.ts op list (malformed lists are rejected by the realtime scan). */
function readVarUint(b: Uint8Array): number {
  let v = 0;
  let mul = 1;
  for (let i = 0; i < b.length && i < 8; i++) {
    v += (b[i] & 0x7f) * mul;
    if ((b[i] & 0x80) === 0) return v;
    mul *= 128;
  }
  throw fail.badRequest('malformed op list header');
}
