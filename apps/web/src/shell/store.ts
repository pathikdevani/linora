// Framework-free stores for shell state that lives outside React (auth user, file metadata, status,
// presence). Same shape as the editor's stores (@linorahq/editor Store<T>), so one hook reads both.

export interface ReadStore<T> {
  subscribe(cb: () => void): () => void;
  getSnapshot(): T;
}

export class ValueStore<T> implements ReadStore<T> {
  private value: T;
  private readonly subs = new Set<() => void>();

  constructor(value: T) {
    this.value = value;
  }

  readonly subscribe = (cb: () => void): (() => void) => {
    this.subs.add(cb);
    return () => {
      this.subs.delete(cb);
    };
  };

  readonly getSnapshot = (): T => this.value;

  /** Replaces the snapshot and notifies, unless `equal` says nothing changed. */
  set(next: T, equal: (a: T, b: T) => boolean = Object.is): void {
    if (equal(this.value, next)) return;
    this.value = next;
    for (const cb of [...this.subs]) cb();
  }
}
