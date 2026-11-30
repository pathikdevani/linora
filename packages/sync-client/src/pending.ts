// Pending property keys (sync.md "Optimistic replica"): one entry per (node, prop) this client has
// written and the server has not acknowledged yet. Size = in-flight edits only, never per node.
//
// An entry holds the canonical value under the local write (the shadow) and the seq that produced it,
// so an ACK can decide last-writer-wins even when it arrives after later broadcasts (a dedupe ACK
// after reconnect carries the original, lower seq).

import type { NodeId, PropId, Seq, Value } from '@linorahq/shared';

export interface KeyEntry {
  /** Canonical value of the key, without this client's unacked writes (undefined = node did not exist). */
  shadow: Value | undefined;
  /** Seq of the canonical write behind `shadow` (the replica's seq when it was captured). */
  shadowSeq: Seq;
  /** Latest batch that writes this key (identity only). */
  last: object;
  /** True while at least one pending write to the key is predicted to be accepted (the doc shows it). */
  live: boolean;
}

export class PendingKeys {
  private readonly nodes = new Map<NodeId, Map<PropId, KeyEntry>>();
  private count = 0;

  get size(): number {
    return this.count;
  }

  hasNode(id: NodeId): boolean {
    return this.nodes.has(id);
  }

  get(id: NodeId, p: PropId): KeyEntry | undefined {
    return this.nodes.get(id)?.get(p);
  }

  /** The entry for (id, p), created with the given shadow when absent. */
  ensure(id: NodeId, p: PropId, shadow: Value | undefined, shadowSeq: Seq, last: object): KeyEntry {
    let props = this.nodes.get(id);
    if (!props) {
      props = new Map();
      this.nodes.set(id, props);
    }
    let e = props.get(p);
    if (!e) {
      e = { shadow, shadowSeq, last, live: true };
      props.set(p, e);
      this.count++;
    }
    return e;
  }

  delete(id: NodeId, p: PropId): void {
    const props = this.nodes.get(id);
    if (!props || !props.delete(p)) return;
    this.count--;
    if (props.size === 0) this.nodes.delete(id);
  }

  forEach(fn: (id: NodeId, p: PropId, e: KeyEntry) => void): void {
    for (const [id, props] of this.nodes) for (const [p, e] of props) fn(id, p, e);
  }

  /** Entries grouped by node (rebase writes one SET per node). */
  forEachNode(fn: (id: NodeId, props: ReadonlyMap<PropId, KeyEntry>) => void): void {
    for (const [id, props] of this.nodes) fn(id, props);
  }

  clear(): void {
    this.nodes.clear();
    this.count = 0;
  }
}
