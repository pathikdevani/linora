// useStore: reads a framework-free store (the editor's EditorStore parts or a shell ValueStore) through
// useSyncExternalStore with a selector (ADR 0025 rule 2). The selected value is memoized per snapshot and
// compared with `equal`, so a store tick re-renders only components whose slice changed. Pass selectors
// and comparators that are stable (module-level), or the memo resets on every render.

import { useMemo, useSyncExternalStore } from 'react';
import type { ReadStore } from './store.ts';

const identity = <T,>(v: T): T => v;

export function useStore<T>(store: ReadStore<T>): T;
export function useStore<T, S>(store: ReadStore<T>, select: (snap: T) => S, equal?: (a: S, b: S) => boolean): S;
export function useStore<T, S>(store: ReadStore<T>, select: (snap: T) => S = identity as (snap: T) => S, equal: (a: S, b: S) => boolean = Object.is): S {
  const get = useMemo(() => {
    let has = false;
    let snap: T;
    let value: S;
    return (): S => {
      const next = store.getSnapshot();
      if (has && next === snap) return value;
      const v = select(next);
      snap = next;
      if (has && equal(value, v)) return value;
      has = true;
      value = v;
      return v;
    };
  }, [store, select, equal]);
  return useSyncExternalStore(store.subscribe, get, get);
}
