import { useSyncExternalStore } from 'react';

/** Minimal external store: immutable state object, shallow-merged updates, selector hooks. */
export interface Store<S> {
  get(): S;
  /** Shallow-merge a partial state. Listeners run only if at least one field actually changed (Object.is). */
  set(partial: Partial<S> | ((s: S) => Partial<S>)): void;
  subscribe(listener: () => void): () => void;
}

export function createStore<S extends object>(initial: S): Store<S> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(partial) {
      const p = typeof partial === 'function' ? partial(state) : partial;
      let changed = false;
      for (const k in p) {
        if (!Object.is(state[k], p[k])) { changed = true; break; }
      }
      if (!changed) return;
      state = { ...state, ...p };
      for (const l of [...listeners]) l();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/**
 * Subscribe a component to one slice of a store. The selector must return a value that is reference-stable while
 * the underlying data is unchanged (a state field, a Map lookup, a primitive) — never build a new object in it.
 */
export function useStore<S, T>(store: Store<S>, selector: (s: S) => T): T {
  return useSyncExternalStore(store.subscribe, () => selector(store.get()));
}
