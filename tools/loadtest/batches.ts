// Op batches an editor sends (ADR 0801): a setup batch that creates its own nodes, then steady batches of
// ~5 ops. Op 0 of every steady batch is the latency carrier (SET x/y of the timestamp anchor, see wire.ts).
//   plain       SETs on the editor's anchors (move, resize, fill, rotation, opacity)
//   structural  CREATE a scratch rect, reparent the previous one into the editor's frame, DELETE the one
//               before (exercises StructIndex create/reparent/delete paths and the node-limit counters)
//   invalid     a plain batch whose last op is deliberately invalid, with a known expected rejection; ten
//               kinds cover both stateless (ScanBatch) and structural (StructIndex) verdicts
// The expectations are checked against the real rules in loadtest.test.mjs (DocCore.apply) and against the
// server's ACKs at run time.

import { CLIENT_LIMIT, NodeKind, OpKind, Prop, ROOT_ID, Reject, makeNodeId, type NodeId, type Op, type RejectReason } from '@linorahq/shared';
import { keyBetween } from '@linorahq/doc/keys';

export const FRAME = 1;
/** Rect whose x/y carry the timestamp. */
export const TS_ANCHOR = 2;
export const ANCHORS = [3, 4, 5] as const;
const SCRATCH_BASE = 1000;
const BAD_BASE = 300_000_000;
const MISSING = 500_000_000;

export interface Editor {
  clientId: number;
  scratch: number;
  rootKey: string | null;
  frameKey: string | null;
  setNo: number;
  invalidNo: number;
  bad: number;
}

export function newEditor(clientId: number): Editor {
  return { clientId, scratch: 0, rootKey: null, frameKey: null, setNo: 0, invalidNo: 0, bad: 0 };
}

const id = (ed: Editor, counter: number): NodeId => makeNodeId(ed.clientId, counter);

function nextRootKey(ed: Editor): string {
  ed.rootKey = keyBetween(ed.rootKey, null);
  return ed.rootKey;
}

function nextFrameKey(ed: Editor): string {
  ed.frameKey = keyBetween(ed.frameKey, null);
  return ed.frameKey;
}

export function setupOps(ed: Editor): Op[] {
  const ops: Op[] = [
    {
      k: OpKind.CREATE,
      id: id(ed, FRAME),
      kind: NodeKind.FRAME,
      parent: ROOT_ID,
      key: nextRootKey(ed),
      props: [
        { p: Prop.X, v: 0 },
        { p: Prop.Y, v: 0 },
        { p: Prop.W, v: 800 },
        { p: Prop.H, v: 600 },
        { p: Prop.FILL, v: 0xffffffff },
      ],
    },
  ];
  for (const c of [TS_ANCHOR, ...ANCHORS]) {
    ops.push({
      k: OpKind.CREATE,
      id: id(ed, c),
      kind: NodeKind.RECT,
      parent: ROOT_ID,
      key: nextRootKey(ed),
      props: [
        { p: Prop.X, v: c * 10 },
        { p: Prop.Y, v: c * 10 },
        { p: Prop.W, v: 100 },
        { p: Prop.H, v: 80 },
        { p: Prop.FILL, v: 0xff3366ff },
      ],
    });
  }
  return ops;
}

export type BatchKind = 'plain' | 'structural' | 'invalid';

export interface Batch {
  ops: Op[];
  kind: BatchKind;
  /** Index of the deliberately invalid op, or -1. */
  expIndex: number;
  expReason: RejectReason | 0;
  /** Which invalid kind (INVALID_KINDS index), or -1. */
  invalidKind: number;
}

function plainSet(ed: Editor): Op {
  const n = ed.setNo++;
  const v = (n * 37) % 5000;
  switch (n % 6) {
    case 0:
      return { k: OpKind.SET, id: id(ed, ANCHORS[0]), props: [{ p: Prop.X, v }, { p: Prop.Y, v: 5000 - v }] };
    case 1:
      return { k: OpKind.SET, id: id(ed, ANCHORS[1]), props: [{ p: Prop.W, v: 1 + (v % 500) }, { p: Prop.H, v: 1 + ((v * 7) % 500) }] };
    case 2:
      return { k: OpKind.SET, id: id(ed, ANCHORS[2]), props: [{ p: Prop.FILL, v: (0xff000000 | (n * 2654435761)) >>> 0 }] };
    case 3:
      return { k: OpKind.SET, id: id(ed, FRAME), props: [{ p: Prop.X, v: v % 1000 }, { p: Prop.Y, v: (v * 3) % 1000 }] };
    case 4:
      return { k: OpKind.SET, id: id(ed, ANCHORS[0]), props: [{ p: Prop.ROTATION, v: (n % 628) / 100 }] };
    default:
      return { k: OpKind.SET, id: id(ed, ANCHORS[1]), props: [{ p: Prop.OPACITY, v: 0.25 + (n % 3) * 0.25 }] };
  }
}

export const INVALID_KINDS = [
  'set_nan',
  'set_out_of_range',
  'create_foreign_id',
  'create_bad_key',
  'set_missing_node',
  'create_missing_parent',
  'reparent_under_rect',
  'delete_root',
  'set_prop_not_allowed',
  'create_bad_kind',
] as const;

function invalidOp(ed: Editor, which: number): { op: Op; reason: RejectReason } {
  const a = id(ed, ANCHORS[0]);
  switch (which) {
    case 0:
      return { op: { k: OpKind.SET, id: a, props: [{ p: Prop.X, v: NaN }] }, reason: Reject.BAD_VALUE };
    case 1:
      return { op: { k: OpKind.SET, id: a, props: [{ p: Prop.X, v: 2e6 }] }, reason: Reject.BAD_VALUE };
    case 2: {
      const other = ed.clientId + 1 < CLIENT_LIMIT ? ed.clientId + 1 : ed.clientId - 1;
      return { op: { k: OpKind.CREATE, id: makeNodeId(other, 7), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a0', props: [] }, reason: Reject.FOREIGN_ID };
    }
    case 3:
      return { op: { k: OpKind.CREATE, id: id(ed, BAD_BASE + ed.bad++), kind: NodeKind.RECT, parent: ROOT_ID, key: '!', props: [] }, reason: Reject.BAD_KEY };
    case 4:
      return { op: { k: OpKind.SET, id: id(ed, MISSING), props: [{ p: Prop.X, v: 1 }] }, reason: Reject.NODE_MISSING };
    case 5:
      return { op: { k: OpKind.CREATE, id: id(ed, BAD_BASE + ed.bad++), kind: NodeKind.RECT, parent: id(ed, MISSING + 1), key: 'a0', props: [] }, reason: Reject.PARENT_MISSING };
    case 6:
      return { op: { k: OpKind.SET, id: a, props: [{ p: Prop.PARENT_INDEX, v: { parent: id(ed, ANCHORS[1]), key: 'a0' } }] }, reason: Reject.BAD_PARENT };
    case 7:
      return { op: { k: OpKind.DELETE, ids: [ROOT_ID] }, reason: Reject.ROOT_IMMUTABLE };
    case 8:
      return { op: { k: OpKind.SET, id: a, props: [{ p: Prop.TEXT, v: 'x' }] }, reason: Reject.NOT_ALLOWED };
    default:
      // 7 is not a node kind
      return { op: { k: OpKind.CREATE, id: id(ed, BAD_BASE + ed.bad++), kind: 7 as NodeKind, parent: ROOT_ID, key: 'a0', props: [] }, reason: Reject.BAD_KIND };
  }
}

/** One steady batch. `x`, `y`: the timestamp (wire.ts tsSplit). `r`: uniform [0, 1) choosing the kind. */
export function steadyBatch(ed: Editor, x: number, y: number, opsPerBatch: number, r: number, structuralShare: number, invalidShare: number): Batch {
  const n = Math.max(1, opsPerBatch);
  const ops: Op[] = [{ k: OpKind.SET, id: id(ed, TS_ANCHOR), props: [{ p: Prop.X, v: x }, { p: Prop.Y, v: y }] }];
  let kind: BatchKind = 'plain';
  if (n >= 2 && r < invalidShare) kind = 'invalid';
  else if (n >= 2 && r < invalidShare + structuralShare) kind = 'structural';
  if (kind === 'structural') {
    const k = ed.scratch++;
    ops.push({
      k: OpKind.CREATE,
      id: id(ed, SCRATCH_BASE + k),
      kind: NodeKind.RECT,
      parent: ROOT_ID,
      key: nextRootKey(ed),
      props: [
        { p: Prop.X, v: (k * 13) % 2000 },
        { p: Prop.Y, v: (k * 29) % 2000 },
        { p: Prop.W, v: 40 },
        { p: Prop.H, v: 40 },
      ],
    });
    if (k >= 1 && ops.length < n) ops.push({ k: OpKind.SET, id: id(ed, SCRATCH_BASE + k - 1), props: [{ p: Prop.PARENT_INDEX, v: { parent: id(ed, FRAME), key: nextFrameKey(ed) } }] });
    if (k >= 2 && ops.length < n) ops.push({ k: OpKind.DELETE, ids: [id(ed, SCRATCH_BASE + k - 2)] });
  }
  while (ops.length < n) ops.push(plainSet(ed));
  if (kind === 'invalid') {
    const which = ed.invalidNo++ % INVALID_KINDS.length;
    const { op, reason } = invalidOp(ed, which);
    ops[n - 1] = op;
    return { ops, kind, expIndex: n - 1, expReason: reason, invalidKind: which };
  }
  return { ops, kind, expIndex: -1, expReason: 0, invalidKind: -1 };
}
